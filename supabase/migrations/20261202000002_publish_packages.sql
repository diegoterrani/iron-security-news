-- Central de publicação (pedido de 02/12/2026): as peças chegam PRONTAS ao NEWS (texto, título, capa, mídia) e
-- o admin dispara cada uma no seu botão, ou o pacote inteiro de uma vez, agora ou no horário marcado.
--
-- Modelo:
--   publish_packages = uma peça (episódio do Plantão, dia de campanha…);
--   campaign_posts   = um item por destino (já existia), agora com package_id.
-- Estado "Pronto" = status 'pending' com scheduled_for NULL: o executor só pega scheduled_for <= now(), então um
-- item pronto nunca sai sozinho. Disparar = marcar o horário (publish_item_dispatch / publish_package_dispatch).
-- WhatsApp (grupo): o item guarda o texto; o disparo põe a mensagem na fila whatsapp_posts (relay da VPS), com o
-- mesmo teto de 10 envios em 24 h dos outros caminhos.

-- ---------------------------------------------------------------------------
-- Pacotes
create table if not exists public.publish_packages (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references brands(id),
  title text not null check (char_length(btrim(title)) between 1 and 120),
  kind text not null default 'campanha' check (kind in ('plantao', 'campanha', 'story')),
  -- Idempotência da automação (ex.: 'plantao-2026-12-02'): a mesma chave nunca cria dois pacotes.
  source_key text check (source_key is null or source_key ~ '^[a-z0-9][a-z0-9._-]{2,79}$'),
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists publish_packages_source_key on public.publish_packages (source_key) where source_key is not null;
create index if not exists publish_packages_recent on public.publish_packages (created_at desc);

drop trigger if exists t_publish_packages_upd on public.publish_packages;
create trigger t_publish_packages_upd before update on public.publish_packages for each row execute function set_updated_at();

alter table public.publish_packages enable row level security;
drop policy if exists read_publish_packages on public.publish_packages;
create policy read_publish_packages on public.publish_packages for select to authenticated using (has_role('viewer'));
revoke all on public.publish_packages from anon;
revoke insert, update, delete, truncate, references, trigger on public.publish_packages from authenticated;
grant select on public.publish_packages to authenticated, ironnews_web, ironnews_exec;

-- ---------------------------------------------------------------------------
-- Itens: pacote, estado Pronto e destino WhatsApp
alter table public.campaign_posts add column if not exists package_id uuid references public.publish_packages(id) on delete restrict;
create index if not exists campaign_posts_package on public.campaign_posts (package_id) where package_id is not null;
alter table public.campaign_posts alter column scheduled_for drop not null;

alter table public.campaign_posts drop constraint if exists campaign_posts_channel_check;
alter table public.campaign_posts add constraint campaign_posts_channel_check
  check (channel in ('instagram', 'linkedin', 'whatsapp'));
alter table public.campaign_posts drop constraint if exists campaign_posts_format_check;
alter table public.campaign_posts add constraint campaign_posts_format_check
  check ((channel = 'instagram' and format in ('reel', 'carousel'))
      or (channel = 'linkedin' and format in ('video', 'document', 'image'))
      or (channel = 'whatsapp' and format = 'text'));
-- Texto puro (WhatsApp) não leva arquivo; os outros formatos levam de 1 a 10.
alter table public.campaign_posts drop constraint if exists campaign_posts_media_check;
alter table public.campaign_posts add constraint campaign_posts_media_check
  check (case when format = 'text' then cardinality(media) = 0 else cardinality(media) between 1 and 10 end);
-- Sem horário só enquanto Pronto (pending) ou cancelado antes de disparar (skipped).
alter table public.campaign_posts drop constraint if exists campaign_posts_scheduled_check;
alter table public.campaign_posts add constraint campaign_posts_scheduled_check
  check (scheduled_for is not null or status in ('pending', 'skipped'));

-- ---------------------------------------------------------------------------
-- Cria um pacote (painel). A automação cria pelo próprio caminho (F2).
create or replace function public.publish_package_create(p_title text, p_kind text default 'campanha') returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.review_guard('admin');
  rid uuid;
begin
  if char_length(btrim(coalesce(p_title, ''))) not between 1 and 120 then
    raise exception 'VALIDATION_ERROR: dê um nome ao pacote (até 120 caracteres)' using errcode = '22023';
  end if;
  if coalesce(p_kind, '') not in ('plantao', 'campanha', 'story') then
    raise exception 'VALIDATION_ERROR: tipo de pacote inválido' using errcode = '22023';
  end if;
  insert into publish_packages (brand_id, title, kind, created_by)
  values ((select id from brands where slug = 'iron'), btrim(p_title), p_kind, uid)
  returning id into rid;
  insert into audit_log (actor, action, entity, entity_id, diff)
  values (uid, 'package.create', 'publish_package', rid::text, jsonb_build_object('title', btrim(p_title), 'kind', p_kind));
  return json_build_object('id', rid);
end $$;

-- ---------------------------------------------------------------------------
-- Cria um item. Igual à versão anterior, mais: p_package (pacote do item), p_hold (fica Pronto, sem horário) e o
-- destino whatsapp/text. A assinatura antiga sai para o PostgREST não ficar com duas versões.
drop function if exists public.campaign_post_create(text, channel, text, text, text, text[], timestamptz, text, text, text);

create or replace function public.campaign_post_create(
  p_campaign text, p_channel channel, p_target text, p_format text, p_caption text,
  p_media text[], p_scheduled_for timestamptz default null,
  p_first_comment text default null, p_doc_title text default null, p_cover text default null,
  p_package uuid default null, p_hold boolean default false
) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.review_guard('admin');
  brand uuid;
  integ uuid;
  rid uuid;
  path text;
  ext text;
  sz bigint;
  media text[] := coalesce(p_media, '{}');
  n int := coalesce(cardinality(p_media), 0);
  allowed text[];
  max_bytes bigint;
  max_caption int := case p_channel when 'instagram' then 2200 when 'whatsapp' then 1500 else 3000 end;
  hold boolean := coalesce(p_hold, false);
  when_ts timestamptz := case when coalesce(p_hold, false) then null else coalesce(p_scheduled_for, now()) end;
  valid_at timestamptz := coalesce(case when coalesce(p_hold, false) then null else p_scheduled_for end, now());
  where_label text := case p_target when 'member' then 'no perfil' when 'organization' then 'na página' else '' end;
  cover_path text := nullif(btrim(coalesce(p_cover, '')), '');
begin
  if p_channel not in ('instagram', 'linkedin', 'whatsapp')
     or coalesce(p_target, '') not in ('default', 'member', 'organization')
     or (p_channel = 'linkedin') <> (p_target <> 'default') then
    raise exception 'VALIDATION_ERROR: destino inválido' using errcode = '22023';
  end if;
  if p_channel = 'whatsapp' and not hold then
    raise exception 'VALIDATION_ERROR: o WhatsApp entra como Pronto e sai pelo botão Disparar' using errcode = '22023';
  end if;
  if p_package is not null and not exists (select 1 from publish_packages where id = p_package) then
    raise exception 'VALIDATION_ERROR: pacote não encontrado' using errcode = '22023';
  end if;

  -- Formato → arquivos aceitos, quantidade e tamanho máximo (limites das APIs, com folga).
  case
    when p_channel = 'instagram' and p_format = 'reel' then
      allowed := array['mp4']; max_bytes := 300 * 1024 * 1024;
      if n <> 1 then raise exception 'VALIDATION_ERROR: o Reels leva 1 vídeo MP4' using errcode = '22023'; end if;
    when p_channel = 'instagram' and p_format = 'carousel' then
      allowed := array['jpg', 'jpeg', 'png']; max_bytes := 8 * 1024 * 1024;
      if n not between 2 and 10 then raise exception 'VALIDATION_ERROR: o carrossel do Instagram leva de 2 a 10 imagens' using errcode = '22023'; end if;
    when p_channel = 'linkedin' and p_format = 'video' then
      allowed := array['mp4']; max_bytes := 500 * 1024 * 1024;
      if n <> 1 then raise exception 'VALIDATION_ERROR: o vídeo do LinkedIn leva 1 arquivo MP4' using errcode = '22023'; end if;
    when p_channel = 'linkedin' and p_format = 'document' then
      allowed := array['pdf']; max_bytes := 100 * 1024 * 1024;
      if n <> 1 then raise exception 'VALIDATION_ERROR: o carrossel do LinkedIn leva 1 PDF' using errcode = '22023'; end if;
      if char_length(btrim(coalesce(p_doc_title, ''))) not between 1 and 200 then
        raise exception 'VALIDATION_ERROR: dê um título ao documento (aparece no LinkedIn)' using errcode = '22023';
      end if;
    when p_channel = 'linkedin' and p_format = 'image' then
      allowed := array['jpg', 'jpeg', 'png']; max_bytes := 8 * 1024 * 1024;
      if n <> 1 then raise exception 'VALIDATION_ERROR: o post com imagem leva 1 imagem' using errcode = '22023'; end if;
    when p_channel = 'whatsapp' and p_format = 'text' then
      allowed := array[]::text[]; max_bytes := 0;
      if n <> 0 then raise exception 'VALIDATION_ERROR: a mensagem do WhatsApp é só texto (o link gera a prévia)' using errcode = '22023'; end if;
    else
      raise exception 'VALIDATION_ERROR: formato inválido para o destino' using errcode = '22023';
  end case;

  if char_length(btrim(coalesce(p_campaign, ''))) not between 1 and 80 then
    raise exception 'VALIDATION_ERROR: dê um nome à campanha (até 80 caracteres)' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_caption, ''))) not between 1 and max_caption then
    raise exception 'VALIDATION_ERROR: o texto precisa ter de 1 a % caracteres', max_caption using errcode = '22023';
  end if;
  if p_first_comment is not null and (p_channel <> 'linkedin' or char_length(btrim(p_first_comment)) not between 1 and 1250) then
    raise exception 'VALIDATION_ERROR: o 1º comentário é só para o LinkedIn, com até 1.250 caracteres' using errcode = '22023';
  end if;
  if when_ts is not null and (when_ts < now() - interval '5 minutes' or when_ts > now() + interval '60 days') then
    raise exception 'VALIDATION_ERROR: escolha um horário entre agora e os próximos 60 dias' using errcode = '22023';
  end if;

  -- Cada arquivo: caminho da campanha, extensão do formato, enviado por este usuário, tamanho dentro do limite.
  foreach path in array media loop
    if path is null or path !~ '^campanhas/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(mp4|jpg|jpeg|png|pdf)$' then
      raise exception 'VALIDATION_ERROR: arquivo inválido' using errcode = '22023';
    end if;
    ext := lower(substring(path from '\.([A-Za-z0-9]+)$'));
    if not ext = any(allowed) then
      raise exception 'VALIDATION_ERROR: arquivo .% não serve para este formato', ext using errcode = '22023';
    end if;
    select coalesce((o.metadata ->> 'size')::bigint, 0) into sz
      from storage.objects o
     where o.bucket_id = 'media' and o.name = path and o.owner_id = uid::text;
    if not found then
      raise exception 'VALIDATION_ERROR: arquivo não encontrado no Storage (envie de novo)' using errcode = '22023';
    end if;
    if sz <= 0 or sz > max_bytes then
      raise exception 'VALIDATION_ERROR: arquivo com tamanho fora do limite (até % MB)', max_bytes / 1024 / 1024 using errcode = '22023';
    end if;
  end loop;

  -- Capa (opcional, só Reels): JPEG/PNG de até 8 MB, na mesma pasta do vídeo, enviada por este usuário.
  if cover_path is not null then
    if p_format <> 'reel' then
      raise exception 'VALIDATION_ERROR: capa só no Reels' using errcode = '22023';
    end if;
    if cover_path !~ '^campanhas/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(jpg|jpeg|png)$'
       or split_part(cover_path, '/', 2) <> split_part(media[1], '/', 2) then
      raise exception 'VALIDATION_ERROR: capa inválida (use JPG ou PNG)' using errcode = '22023';
    end if;
    select coalesce((o.metadata ->> 'size')::bigint, 0) into sz
      from storage.objects o
     where o.bucket_id = 'media' and o.name = cover_path and o.owner_id = uid::text;
    if not found then
      raise exception 'VALIDATION_ERROR: capa não encontrada no Storage (envie de novo)' using errcode = '22023';
    end if;
    if sz <= 0 or sz > 8 * 1024 * 1024 then
      raise exception 'VALIDATION_ERROR: capa com até 8 MB' using errcode = '22023';
    end if;
  end if;

  select id into brand from brands where slug = 'iron';
  -- Rede com conta (IG/LinkedIn): precisa estar conectada e válida no horário (ou agora, se ficar Pronto).
  -- No disparo a conta é conferida de novo.
  if p_channel <> 'whatsapp' then
    select i.id into integ from integrations i
     where i.brand_id = brand and i.channel = p_channel and i.lang = 'pt' and i.target = p_target
       and i.status = 'active' and (i.expires_at is null or i.expires_at > valid_at);
    if integ is null then
      raise exception 'VALIDATION_ERROR: nenhuma conta % conectada % válida até o horário escolhido (Integrações)',
        case when p_channel = 'instagram' then 'do Instagram' else 'do LinkedIn' end, where_label using errcode = '22023';
    end if;
  end if;

  insert into campaign_posts (brand_id, campaign, channel, target, format, caption, first_comment, doc_title, media, cover,
                              integration_id, scheduled_for, created_by, package_id)
  values (brand, btrim(p_campaign), p_channel, p_target, p_format, btrim(p_caption), nullif(btrim(p_first_comment), ''),
          nullif(btrim(p_doc_title), ''), media, cover_path, integ, when_ts, uid, p_package)
  returning id into rid;

  insert into audit_log (actor, action, entity, entity_id, diff)
  values (uid, case when hold then 'campaign.ready' else 'campaign.schedule' end, 'campaign_post', rid::text,
          jsonb_build_object('campaign', btrim(p_campaign), 'channel', p_channel, 'target', p_target, 'format', p_format,
                             'scheduled_for', when_ts, 'files', n, 'cover', cover_path is not null, 'package', p_package));
  return json_build_object('id', rid, 'status', case when hold then 'ready' else 'pending' end, 'scheduled_for', when_ts);
end $$;

-- ---------------------------------------------------------------------------
-- Disparo. A regra fica numa função interna (sem guarda) usada pelo disparo individual e pelo geral.
create or replace function public._publish_item_dispatch(p_uid uuid, p_id uuid, p_when timestamptz) returns text
language plpgsql security definer set search_path = public as $$
declare
  it campaign_posts;
  integ uuid;
  recent int;
  wa uuid;
begin
  select * into it from campaign_posts where id = p_id for update;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  if it.status <> 'pending' or it.scheduled_for is not null then
    raise exception 'INVALID_STATE' using errcode = 'P0001';
  end if;
  if p_when < now() - interval '5 minutes' or p_when > now() + interval '60 days' then
    raise exception 'VALIDATION_ERROR: escolha um horário entre agora e os próximos 60 dias' using errcode = '22023';
  end if;

  if it.channel = 'whatsapp' then
    -- Mesmo teto dos outros caminhos (número pessoal: o WhatsApp bloqueia quem dispara demais).
    select count(*) into recent from audit_log
     where action = 'post.whatsapp_request' and created_at > now() - interval '24 hours';
    if recent >= 10 then
      raise exception 'VALIDATION_ERROR: limite de 10 envios ao WhatsApp em 24 h atingido' using errcode = '22023';
    end if;
    insert into whatsapp_posts (story_id, lang, body, send_after, dedupe_key, requested_by)
    values (null, 'pt', it.caption, p_when, 'pub-' || replace(it.id::text, '-', ''), p_uid)
    returning id into wa;
    insert into audit_log (actor, action, entity, entity_id, diff)
    values (p_uid, 'post.whatsapp_request', 'whatsapp_post', wa::text,
            jsonb_build_object('channel', 'whatsapp', 'send_after', p_when, 'chars', char_length(it.caption),
                               'via', 'central', 'campaign_post', it.id));
    -- O item sai da fila da Central: daqui em diante quem envia é o relay (status em whatsapp_posts).
    update campaign_posts set status = 'published', scheduled_for = p_when, external_id = wa::text,
                              published_at = now(), last_error = null
     where id = it.id;
  else
    select i.id into integ from integrations i
     where i.brand_id = it.brand_id and i.channel = it.channel and i.lang = 'pt' and i.target = it.target
       and i.status = 'active' and (i.expires_at is null or i.expires_at > p_when);
    if integ is null then
      raise exception 'VALIDATION_ERROR: a conta do % não está conectada ou vence antes do horário (Integrações)',
        case when it.channel = 'instagram' then 'Instagram' else 'LinkedIn' end using errcode = '22023';
    end if;
    update campaign_posts set scheduled_for = p_when, integration_id = integ, last_error = null where id = it.id;
  end if;

  insert into audit_log (actor, action, entity, entity_id, diff)
  values (p_uid, 'campaign.dispatch', 'campaign_post', it.id::text,
          jsonb_build_object('channel', it.channel, 'format', it.format, 'scheduled_for', p_when, 'package', it.package_id));
  return it.channel::text;
end $$;
revoke all on function public._publish_item_dispatch(uuid, uuid, timestamptz) from public, anon, authenticated;

create or replace function public.publish_item_dispatch(p_id uuid, p_when timestamptz default null) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.review_guard('admin');
  when_ts timestamptz := coalesce(p_when, now());
begin
  perform public._publish_item_dispatch(uid, p_id, when_ts);
  return json_build_object('id', p_id, 'scheduled_for', when_ts);
end $$;

-- Dispara todos os itens Prontos do pacote. Um item com problema (ex.: conta desconectada) não segura os
-- outros: cada um roda num bloco próprio e o erro volta na lista "failed".
create or replace function public.publish_package_dispatch(p_package uuid, p_when timestamptz default null) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.review_guard('admin');
  when_ts timestamptz := coalesce(p_when, now());
  r record;
  ok int := 0;
  failed jsonb := '[]'::jsonb;
begin
  if not exists (select 1 from publish_packages where id = p_package) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  for r in select id, channel::text as channel, format from campaign_posts
            where package_id = p_package and status = 'pending' and scheduled_for is null
            order by case channel when 'whatsapp' then 1 else 0 end, created_at
  loop
    begin
      perform public._publish_item_dispatch(uid, r.id, when_ts);
      ok := ok + 1;
    exception when others then
      failed := failed || jsonb_build_object('id', r.id, 'channel', r.channel, 'format', r.format,
                                             'error', regexp_replace(sqlerrm, '^.*VALIDATION_ERROR:\s*', ''));
    end;
  end loop;
  if ok = 0 and jsonb_array_length(failed) = 0 then
    raise exception 'VALIDATION_ERROR: nenhum item pronto para disparar neste pacote' using errcode = '22023';
  end if;
  return json_build_object('dispatched', ok, 'failed', failed, 'scheduled_for', when_ts);
end $$;

-- Edita o texto de um item enquanto ele está Pronto (depois de disparado, não muda mais).
create or replace function public.publish_item_update(
  p_id uuid, p_caption text, p_first_comment text default null, p_doc_title text default null
) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.review_guard('admin');
  it campaign_posts;
  max_caption int;
begin
  select * into it from campaign_posts where id = p_id for update;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  if it.status <> 'pending' or it.scheduled_for is not null then
    raise exception 'INVALID_STATE' using errcode = 'P0001';
  end if;
  max_caption := case it.channel when 'instagram' then 2200 when 'whatsapp' then 1500 else 3000 end;
  if char_length(btrim(coalesce(p_caption, ''))) not between 1 and max_caption then
    raise exception 'VALIDATION_ERROR: o texto precisa ter de 1 a % caracteres', max_caption using errcode = '22023';
  end if;
  if nullif(btrim(coalesce(p_first_comment, '')), '') is not null
     and (it.channel <> 'linkedin' or char_length(btrim(p_first_comment)) > 1250) then
    raise exception 'VALIDATION_ERROR: o 1º comentário é só para o LinkedIn, com até 1.250 caracteres' using errcode = '22023';
  end if;
  if it.format = 'document' and char_length(btrim(coalesce(p_doc_title, ''))) not between 1 and 200 then
    raise exception 'VALIDATION_ERROR: dê um título ao documento (aparece no LinkedIn)' using errcode = '22023';
  end if;
  update campaign_posts
     set caption = btrim(p_caption),
         first_comment = case when it.channel = 'linkedin' then nullif(btrim(coalesce(p_first_comment, '')), '') else null end,
         doc_title = case when it.format = 'document' then btrim(p_doc_title) else it.doc_title end
   where id = p_id;
  insert into audit_log (actor, action, entity, entity_id, diff)
  values (uid, 'campaign.edit', 'campaign_post', p_id::text, jsonb_build_object('chars', char_length(btrim(p_caption))));
  return json_build_object('id', p_id);
end $$;

-- Tentar de novo: item de rede com conta volta à fila agora (como antes); item de WhatsApp cancelado volta a
-- Pronto (só sai pelo botão Disparar, que confere o teto de envios).
create or replace function public.campaign_post_retry(p_id uuid) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.review_guard('admin');
  ch channel;
begin
  select channel into ch from campaign_posts where id = p_id and status in ('failed', 'skipped') for update;
  if not found then
    raise exception 'INVALID_STATE' using errcode = 'P0001';
  end if;
  update campaign_posts
     set status = 'pending', last_error = null,
         scheduled_for = case when ch = 'whatsapp' then null else now() end
   where id = p_id;
  insert into audit_log (actor, action, entity, entity_id) values (uid, 'campaign.retry', 'campaign_post', p_id::text);
  return json_build_object('id', p_id, 'status', 'pending');
end $$;

revoke all on function public.publish_package_create(text, text) from public, anon;
revoke all on function public.campaign_post_create(text, channel, text, text, text, text[], timestamptz, text, text, text, uuid, boolean) from public, anon;
revoke all on function public.publish_item_dispatch(uuid, timestamptz) from public, anon;
revoke all on function public.publish_package_dispatch(uuid, timestamptz) from public, anon;
revoke all on function public.publish_item_update(uuid, text, text, text) from public, anon;
grant execute on function public.publish_package_create(text, text) to authenticated;
grant execute on function public.campaign_post_create(text, channel, text, text, text, text[], timestamptz, text, text, text, uuid, boolean) to authenticated;
grant execute on function public.publish_item_dispatch(uuid, timestamptz) to authenticated;
grant execute on function public.publish_package_dispatch(uuid, timestamptz) to authenticated;
grant execute on function public.publish_item_update(uuid, text, text, text) to authenticated;
