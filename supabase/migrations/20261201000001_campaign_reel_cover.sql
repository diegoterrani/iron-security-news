-- Reels com capa própria (pedido de 01/12/2026: o vidIQ não manda capa ao Instagram).
--
-- A capa é uma imagem JPEG/PNG enviada junto com o vídeo, na MESMA pasta campanhas/<uuid>/ (mesma policy de
-- upload: admin com MFA). Fica numa coluna própria, e não em media[], para que "media" continue sendo só o que
-- vai ao ar e a regra "Reels = 1 vídeo" não mude. O executor manda a capa como cover_url do contêiner REELS
-- (PNG é convertido para JPEG antes, porque a API só aceita JPEG).

alter table public.campaign_posts add column if not exists cover text;
alter table public.campaign_posts drop constraint if exists campaign_posts_cover_check;
alter table public.campaign_posts add constraint campaign_posts_cover_check
  check (cover is null or (format = 'reel' and cover ~ '^campanhas/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(jpg|jpeg|png)$'));

-- Assinatura nova (p_cover no fim, com default): a antiga sai para o PostgREST não ficar com duas versões
-- ambíguas da mesma função.
drop function if exists public.campaign_post_create(text, channel, text, text, text, text[], timestamptz, text, text);

create or replace function public.campaign_post_create(
  p_campaign text, p_channel channel, p_target text, p_format text, p_caption text,
  p_media text[], p_scheduled_for timestamptz default null,
  p_first_comment text default null, p_doc_title text default null, p_cover text default null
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
  n int := coalesce(cardinality(p_media), 0);
  allowed text[];
  max_bytes bigint;
  max_caption int := case when p_channel = 'instagram' then 2200 else 3000 end;
  when_ts timestamptz := coalesce(p_scheduled_for, now());
  where_label text := case p_target when 'member' then 'no perfil' when 'organization' then 'na página' else '' end;
  cover_path text := nullif(btrim(coalesce(p_cover, '')), '');
begin
  if p_channel not in ('instagram', 'linkedin')
     or coalesce(p_target, '') not in ('default', 'member', 'organization')
     or (p_channel = 'linkedin') <> (p_target <> 'default') then
    raise exception 'VALIDATION_ERROR: destino inválido' using errcode = '22023';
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
    else
      raise exception 'VALIDATION_ERROR: formato inválido para o destino' using errcode = '22023';
  end case;

  if char_length(btrim(coalesce(p_campaign, ''))) not between 1 and 80 then
    raise exception 'VALIDATION_ERROR: dê um nome à campanha (até 80 caracteres)' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_caption, ''))) not between 1 and max_caption then
    raise exception 'VALIDATION_ERROR: a legenda precisa ter de 1 a % caracteres', max_caption using errcode = '22023';
  end if;
  if p_first_comment is not null and (p_channel <> 'linkedin' or char_length(btrim(p_first_comment)) not between 1 and 1250) then
    raise exception 'VALIDATION_ERROR: o 1º comentário é só para o LinkedIn, com até 1.250 caracteres' using errcode = '22023';
  end if;
  if when_ts < now() - interval '5 minutes' or when_ts > now() + interval '60 days' then
    raise exception 'VALIDATION_ERROR: escolha um horário entre agora e os próximos 60 dias' using errcode = '22023';
  end if;

  -- Cada arquivo: caminho da campanha, extensão do formato, enviado por este usuário, tamanho dentro do limite.
  foreach path in array p_media loop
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
       or split_part(cover_path, '/', 2) <> split_part(p_media[1], '/', 2) then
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
  select i.id into integ from integrations i
   where i.brand_id = brand and i.channel = p_channel and i.lang = 'pt' and i.target = p_target
     and i.status = 'active' and (i.expires_at is null or i.expires_at > when_ts);
  if integ is null then
    raise exception 'VALIDATION_ERROR: nenhuma conta % conectada % válida até o horário escolhido (Integrações)',
      case when p_channel = 'instagram' then 'do Instagram' else 'do LinkedIn' end, where_label using errcode = '22023';
  end if;

  insert into campaign_posts (brand_id, campaign, channel, target, format, caption, first_comment, doc_title, media, cover,
                              integration_id, scheduled_for, created_by)
  values (brand, btrim(p_campaign), p_channel, p_target, p_format, btrim(p_caption), nullif(btrim(p_first_comment), ''),
          nullif(btrim(p_doc_title), ''), p_media, cover_path, integ, when_ts, uid)
  returning id into rid;

  insert into audit_log (actor, action, entity, entity_id, diff)
  values (uid, 'campaign.schedule', 'campaign_post', rid::text,
          jsonb_build_object('campaign', btrim(p_campaign), 'channel', p_channel, 'target', p_target, 'format', p_format,
                             'scheduled_for', when_ts, 'files', n, 'cover', cover_path is not null));
  return json_build_object('id', rid, 'status', 'pending', 'scheduled_for', when_ts);
end $$;

revoke all on function public.campaign_post_create(text, channel, text, text, text, text[], timestamptz, text, text, text) from public, anon;
grant execute on function public.campaign_post_create(text, channel, text, text, text, text[], timestamptz, text, text, text) to authenticated;
