-- Central de publicação, fase 2: os criativos aprovados no projeto (Claude) entram na Central como itens
-- PRONTOS, sem sessão de admin com MFA, pela rota /api/automation/v1/publications (token + HMAC próprios,
-- service_role). Nada é publicado aqui: o disparo continua sendo só pelo painel (publish_item_dispatch),
-- então a automação não consegue pôr nada no ar sozinha.
--
-- Escopo mínimo: Reels (1 MP4 + capa opcional), vídeo no LinkedIn (perfil ou página) e texto no WhatsApp.
-- Arquivos só em media/campanhas/auto/<uuid>/ (vídeo = video.mp4, capa = cover.jpg|png na MESMA pasta),
-- caminhos gerados pelo servidor em /uploads.

-- A capa também pode vir da automação (campanhas/auto/<uuid>/cover.*).
alter table public.campaign_posts drop constraint if exists campaign_posts_cover_check;
alter table public.campaign_posts add constraint campaign_posts_cover_check
  check (cover is null or (format = 'reel' and cover ~ '^campanhas/(auto/)?[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}\.(jpg|jpeg|png)$'));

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
  max_caption int := case p_channel when 'instagram' then 2200 when 'whatsapp' then 1500 else 3000 end;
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
    if p_media is not null or cover_path is not null then
      raise exception 'VALIDATION_ERROR: mensagem do WhatsApp não leva arquivo' using errcode = '22023';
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

    if cover_path is not null then
      if p_format <> 'reel' then
        raise exception 'VALIDATION_ERROR: capa só no Reels' using errcode = '22023';
      end if;
      -- A capa fica na MESMA pasta do vídeo (o mesmo upload), nunca noutra peça.
      if cover_path !~ '^campanhas/auto/[0-9a-f-]{36}/cover\.(jpg|png)$' or split_part(cover_path, '/', 3) <> folder then
        raise exception 'VALIDATION_ERROR: capa inválida (use o caminho devolvido pelo upload, na pasta do vídeo)' using errcode = '22023';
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

revoke all on function public.automation_publication_create(uuid, text, text, text, text, channel, text, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.automation_publication_create(uuid, text, text, text, text, channel, text, text, text, text, text, text, text)
  to service_role;
