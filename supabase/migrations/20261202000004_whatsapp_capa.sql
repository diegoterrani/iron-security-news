-- WhatsApp do grupo com imagem (pedido do Terrani em 02/12/2026: o Plantão sai pelo NEWS, e no grupo a
-- mensagem leva uma imagem de capa).
--
-- O item da Central continua sendo format 'text' (sem media[]); a imagem fica na coluna cover, como a capa do
-- Reels. No disparo ela vai para whatsapp_posts.image e o executor manda ao relay como --media. Com imagem o
-- texto vira legenda, e a legenda do WhatsApp vai até 1.024 caracteres.

alter table public.whatsapp_posts add column if not exists image text;
alter table public.whatsapp_posts drop constraint if exists whatsapp_posts_image_check;
alter table public.whatsapp_posts add constraint whatsapp_posts_image_check
  check (image is null or (body is not null and image ~ '^campanhas/(auto/)?[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(jpg|jpeg|png)$'));

alter table public.campaign_posts drop constraint if exists campaign_posts_cover_check;
alter table public.campaign_posts add constraint campaign_posts_cover_check
  check (cover is null or (format in ('reel', 'text')
                           and cover ~ '^campanhas/(auto/)?[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(jpg|jpeg|png)$'));

-- As funções abaixo são as mesmas de 20261202000002 e 20261202000003, mudando só a capa do WhatsApp.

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
  max_caption int := case p_channel when 'instagram' then 2200
                             when 'whatsapp' then case when nullif(btrim(coalesce(p_cover, '')), '') is null then 1500 else 1024 end
                             else 3000 end;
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
      if n <> 0 then raise exception 'VALIDATION_ERROR: a mensagem do WhatsApp não leva arquivo (a imagem vai no campo de capa)' using errcode = '22023'; end if;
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

  -- Capa (opcional): JPEG/PNG de até 8 MB enviada por este usuário. No Reels fica na pasta do vídeo; no
  -- WhatsApp é a imagem que vai junto da mensagem (pasta própria, sem outro arquivo).
  if cover_path is not null then
    if p_format not in ('reel', 'text') then
      raise exception 'VALIDATION_ERROR: capa só no Reels e no WhatsApp' using errcode = '22023';
    end if;
    if cover_path !~ '^campanhas/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(jpg|jpeg|png)$'
       or (p_format = 'reel' and split_part(cover_path, '/', 2) <> split_part(media[1], '/', 2)) then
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
    if it.cover is not null and char_length(it.caption) > 1024 then
      raise exception 'VALIDATION_ERROR: com imagem, o texto do WhatsApp vai até 1.024 caracteres' using errcode = '22023';
    end if;
    insert into whatsapp_posts (story_id, lang, body, image, send_after, dedupe_key, requested_by)
    values (null, 'pt', it.caption, it.cover, p_when, 'pub-' || replace(it.id::text, '-', ''), p_uid)
    returning id into wa;
    insert into audit_log (actor, action, entity, entity_id, diff)
    values (p_uid, 'post.whatsapp_request', 'whatsapp_post', wa::text,
            jsonb_build_object('channel', 'whatsapp', 'send_after', p_when, 'chars', char_length(it.caption), 'image', it.cover is not null,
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
  max_caption := case it.channel when 'instagram' then 2200
                              when 'whatsapp' then case when it.cover is null then 1500 else 1024 end
                              else 3000 end;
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

create or replace function public.automation_publication_create(
  p_actor uuid,
  p_package_key text, p_package_title text, p_package_kind text,
  p_campaign text, p_channel channel, p_target text, p_format text, p_caption text,
  p_media text default null, p_cover text default null, p_first_comment text default null,
  p_dedupe_key text default null
) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.agent_actor(p_actor);
  brand uuid;
  integ uuid;
  pkg uuid;
  rid uuid;
  sz bigint;
  mime text;
  folder text;
  existing record;
  max_caption int := case p_channel when 'instagram' then 2200
                             when 'whatsapp' then case when nullif(btrim(coalesce(p_cover, '')), '') is null then 1500 else 1024 end
                             else 3000 end;
  max_video bigint := case when p_channel = 'instagram' then 300 else 500 end * 1024 * 1024;
  media text[] := '{}';
  cover_path text := nullif(btrim(coalesce(p_cover, '')), '');
begin
  if p_dedupe_key is null or p_dedupe_key !~ '^[a-z0-9][a-z0-9._-]{2,79}$' then
    raise exception 'VALIDATION_ERROR: dedupe_key inválida (a-z, 0-9, ponto, _ e -, 3 a 80)' using errcode = '22023';
  end if;
  -- Mesma chave = mesmo pedido: devolve o item existente (reenvio seguro).
  select id, status, scheduled_for, package_id into existing from campaign_posts where dedupe_key = p_dedupe_key;
  if found then
    return json_build_object('id', existing.id, 'package_id', existing.package_id,
                             'status', case when existing.status = 'pending' and existing.scheduled_for is null then 'ready'
                                            else existing.status::text end,
                             'duplicate', true);
  end if;

  -- Destinos aceitos pela automação.
  if not ((p_channel = 'instagram' and p_target = 'default' and p_format = 'reel')
       or (p_channel = 'linkedin' and p_target in ('member', 'organization') and p_format = 'video')
       or (p_channel = 'whatsapp' and p_target = 'default' and p_format = 'text')) then
    raise exception 'VALIDATION_ERROR: destino não aceito pela automação (Reels, vídeo no LinkedIn ou texto no WhatsApp)'
      using errcode = '22023';
  end if;
  if p_package_key is null or p_package_key !~ '^[a-z0-9][a-z0-9._-]{2,79}$' then
    raise exception 'VALIDATION_ERROR: package_key inválida (a-z, 0-9, ponto, _ e -, 3 a 80)' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_package_title, ''))) not between 1 and 120 then
    raise exception 'VALIDATION_ERROR: dê um título ao pacote (até 120 caracteres)' using errcode = '22023';
  end if;
  if coalesce(p_package_kind, '') not in ('plantao', 'campanha', 'story') then
    raise exception 'VALIDATION_ERROR: tipo de pacote inválido' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_campaign, ''))) not between 1 and 80 then
    raise exception 'VALIDATION_ERROR: dê um nome à campanha (até 80 caracteres)' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_caption, ''))) not between 1 and max_caption then
    raise exception 'VALIDATION_ERROR: o texto precisa ter de 1 a % caracteres', max_caption using errcode = '22023';
  end if;
  if p_first_comment is not null and (p_channel <> 'linkedin' or char_length(btrim(p_first_comment)) not between 1 and 1250) then
    raise exception 'VALIDATION_ERROR: o 1º comentário é só para o LinkedIn, com até 1.250 caracteres' using errcode = '22023';
  end if;

  if p_format = 'text' then
    if p_media is not null then
      raise exception 'VALIDATION_ERROR: mensagem do WhatsApp não leva vídeo (a imagem vai em cover_path)' using errcode = '22023';
    end if;
  else
    if p_media is null or p_media !~ '^campanhas/auto/[0-9a-f-]{36}/video\.mp4$' then
      raise exception 'VALIDATION_ERROR: vídeo inválido (use o caminho devolvido pelo upload)' using errcode = '22023';
    end if;
    select coalesce((o.metadata ->> 'size')::bigint, 0), lower(coalesce(o.metadata ->> 'mimetype', ''))
      into sz, mime from storage.objects o where o.bucket_id = 'media' and o.name = p_media;
    if not found then
      raise exception 'VALIDATION_ERROR: vídeo não encontrado no Storage (envie de novo)' using errcode = '22023';
    end if;
    if sz <= 0 or sz > max_video then
      raise exception 'VALIDATION_ERROR: vídeo com tamanho fora do limite (até % MB)', max_video / 1024 / 1024 using errcode = '22023';
    end if;
    if mime <> 'video/mp4' then
      raise exception 'VALIDATION_ERROR: o vídeo precisa ser video/mp4' using errcode = '22023';
    end if;
    media := array[p_media];
    folder := split_part(p_media, '/', 3);

  end if;

  -- Capa: no Reels, na pasta do vídeo; no WhatsApp, a imagem que vai junto da mensagem.
  if cover_path is not null then
    if p_format not in ('reel', 'text') then
      raise exception 'VALIDATION_ERROR: capa só no Reels e no WhatsApp' using errcode = '22023';
    end if;
    if cover_path !~ '^campanhas/auto/[0-9a-f-]{36}/cover\.(jpg|png)$'
       or (p_format = 'reel' and split_part(cover_path, '/', 3) <> folder) then
      raise exception 'VALIDATION_ERROR: capa inválida (use o caminho devolvido pelo upload)' using errcode = '22023';
    end if;
    select coalesce((o.metadata ->> 'size')::bigint, 0), lower(coalesce(o.metadata ->> 'mimetype', ''))
      into sz, mime from storage.objects o where o.bucket_id = 'media' and o.name = cover_path;
    if not found then
      raise exception 'VALIDATION_ERROR: capa não encontrada no Storage (envie de novo)' using errcode = '22023';
    end if;
    if sz <= 0 or sz > 8 * 1024 * 1024 then
      raise exception 'VALIDATION_ERROR: capa com até 8 MB' using errcode = '22023';
    end if;
    if mime not in ('image/jpeg', 'image/png') then
      raise exception 'VALIDATION_ERROR: a capa precisa ser JPEG ou PNG' using errcode = '22023';
    end if;
  end if;

  select id into brand from brands where slug = 'iron';
  if p_channel <> 'whatsapp' then
    select i.id into integ from integrations i
     where i.brand_id = brand and i.channel = p_channel and i.lang = 'pt' and i.target = p_target
       and i.status = 'active' and (i.expires_at is null or i.expires_at > now());
    if integ is null then
      raise exception 'VALIDATION_ERROR: nenhuma conta % conectada para este destino (Integrações)',
        case when p_channel = 'instagram' then 'do Instagram' else 'do LinkedIn' end using errcode = '22023';
    end if;
  end if;

  -- Pacote pela chave: a mesma chave junta as peças (ex.: Reels e LinkedIn do mesmo vídeo).
  insert into publish_packages (brand_id, title, kind, source_key, created_by)
  values (brand, btrim(p_package_title), p_package_kind, p_package_key, uid)
  on conflict (source_key) where source_key is not null do nothing
  returning id into pkg;
  if pkg is null then
    select id into pkg from publish_packages where source_key = p_package_key;
  end if;

  insert into campaign_posts (brand_id, campaign, channel, target, format, caption, first_comment, media, cover,
                              integration_id, scheduled_for, created_by, package_id, dedupe_key)
  values (brand, btrim(p_campaign), p_channel, p_target, p_format, btrim(p_caption), nullif(btrim(p_first_comment), ''),
          media, cover_path, integ, null, uid, pkg, p_dedupe_key)
  returning id into rid;

  insert into audit_log (actor, action, entity, entity_id, diff)
  values (uid, 'campaign.ready', 'campaign_post', rid::text,
          jsonb_build_object('campaign', btrim(p_campaign), 'channel', p_channel, 'target', p_target, 'format', p_format,
                             'files', cardinality(media), 'cover', cover_path is not null, 'package', pkg,
                             'dedupe_key', p_dedupe_key, 'via', 'automation'));
  return json_build_object('id', rid, 'package_id', pkg, 'status', 'ready', 'duplicate', false);
end $$;

revoke all on function public._publish_item_dispatch(uuid, uuid, timestamptz) from public, anon, authenticated;
