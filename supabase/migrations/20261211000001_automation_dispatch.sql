-- Central de publicação, disparo pela automação do CMO (pedido do Terrani em 11/12/2026: a aprovação das
-- peças passa a ser só pelo WhatsApp, com o agente CMO, e o painel deixa de ser usado para isso).
--
-- Até aqui só o painel (admin + MFA) disparava. Esta migration dá à automação do CMO um disparo próprio,
-- com regras fechadas:
--   - só item Pronto (pending sem horário), por dedupe_key (um item) ou package_key (o pacote inteiro);
--   - approval_ref obrigatório (ex.: "whatsapp:PL14"), que vai para a auditoria junto de cada item;
--   - o horário é opcional (agora, ou até 60 dias à frente) e passa pelas MESMAS checagens do painel
--     (_publish_item_dispatch): conta conectada, teto de 10 envios por dia no WhatsApp, limite de texto;
--   - pedir de novo um item já disparado não dispara de novo: volta o estado atual (reenvio seguro).
-- Só service_role executa; a rota /api/automation/v1/dispatch confere token e HMAC próprios antes.

create or replace function public.automation_publication_dispatch(
  p_actor uuid,
  p_approval_ref text,
  p_package_key text default null,
  p_dedupe_key text default null,
  p_when timestamptz default null
) returns json
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.agent_actor(p_actor);
  when_ts timestamptz := coalesce(p_when, now());
  ref text := btrim(coalesce(p_approval_ref, ''));
  pkg uuid;
  r record;
  dispatched jsonb := '[]'::jsonb;
  already jsonb := '[]'::jsonb;
  failed jsonb := '[]'::jsonb;
begin
  if ref !~ '^[a-z0-9]{2,20}:[A-Za-z0-9._#/-]{1,80}$' then
    raise exception 'VALIDATION_ERROR: approval_ref inválida (ex.: whatsapp:PL14)' using errcode = '22023';
  end if;
  if (p_package_key is null) = (p_dedupe_key is null) then
    raise exception 'VALIDATION_ERROR: informe package_key ou dedupe_key (um dos dois)' using errcode = '22023';
  end if;
  if coalesce(p_package_key, p_dedupe_key) !~ '^[a-z0-9][a-z0-9._-]{2,79}$' then
    raise exception 'VALIDATION_ERROR: chave inválida (a-z, 0-9, ponto, _ e -, 3 a 80)' using errcode = '22023';
  end if;

  if p_package_key is not null then
    select id into pkg from publish_packages where source_key = p_package_key;
    if pkg is null then
      raise exception 'NOT_FOUND' using errcode = 'P0002';
    end if;
  elsif not exists (select 1 from campaign_posts where dedupe_key = p_dedupe_key) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;

  -- WhatsApp por último no pacote, como no painel: as redes com conta não disputam o teto do grupo.
  for r in select id, dedupe_key, channel::text as channel, format, status::text as status, scheduled_for
             from campaign_posts
            where (pkg is not null and package_id = pkg) or (pkg is null and dedupe_key = p_dedupe_key)
            order by case channel when 'whatsapp' then 1 else 0 end, created_at
  loop
    if r.status <> 'pending' or r.scheduled_for is not null then
      already := already || jsonb_build_object('id', r.id, 'dedupe_key', r.dedupe_key, 'channel', r.channel,
                                               'format', r.format, 'scheduled_for', r.scheduled_for,
                                               'status', case when r.status = 'pending' then 'scheduled'
                                                              when r.channel = 'whatsapp' and r.status = 'published' then 'dispatched'
                                                              else r.status end);
      continue;
    end if;
    begin
      perform public._publish_item_dispatch(uid, r.id, when_ts);
      insert into audit_log (actor, action, entity, entity_id, diff)
      values (uid, 'campaign.dispatch_approved', 'campaign_post', r.id::text,
              jsonb_build_object('approval_ref', ref, 'via', 'automation', 'channel', r.channel,
                                 'scheduled_for', when_ts, 'package', pkg, 'dedupe_key', r.dedupe_key));
      dispatched := dispatched || jsonb_build_object('id', r.id, 'dedupe_key', r.dedupe_key, 'channel', r.channel,
                                                     'format', r.format, 'scheduled_for', when_ts);
    exception when others then
      failed := failed || jsonb_build_object('id', r.id, 'dedupe_key', r.dedupe_key, 'channel', r.channel, 'format', r.format,
                                             'error', left(regexp_replace(sqlerrm, '^.*VALIDATION_ERROR:\s*', ''), 300));
    end;
  end loop;

  return json_build_object('scheduled_for', when_ts, 'approval_ref', ref,
                           'dispatched', dispatched, 'already', already, 'failed', failed);
end $$;

-- Estado dos itens para a automação acompanhar até o link público. No WhatsApp o item da Central vira
-- 'published' no disparo; o envio real está em whatsapp_posts (pending → sending → sent | failed).
create or replace function public.automation_publication_status(
  p_package_key text default null,
  p_dedupe_key text default null
) returns json
language plpgsql stable security definer set search_path = public as $$
declare
  pkg uuid;
  items jsonb;
begin
  if (p_package_key is null) = (p_dedupe_key is null) then
    raise exception 'VALIDATION_ERROR: informe package_key ou dedupe_key (um dos dois)' using errcode = '22023';
  end if;
  if p_package_key is not null then
    select id into pkg from publish_packages where source_key = p_package_key;
    if pkg is null then
      raise exception 'NOT_FOUND' using errcode = 'P0002';
    end if;
  end if;

  select coalesce(jsonb_agg(x order by x->>'created_at'), '[]'::jsonb) into items
    from (
      select jsonb_build_object(
               'id', c.id, 'dedupe_key', c.dedupe_key, 'channel', c.channel, 'target', c.target, 'format', c.format,
               'created_at', c.created_at,
               'status', case
                           when c.channel = 'whatsapp' and c.status = 'published' then
                             case w.status when 'sent' then 'published' when 'failed' then 'failed'
                                           when 'sending' then 'publishing' else 'scheduled' end
                           when c.status = 'pending' and c.scheduled_for is null then 'ready'
                           when c.status = 'pending' then 'scheduled'
                           else c.status::text end,
               'scheduled_for', c.scheduled_for,
               'published_at', case when c.channel = 'whatsapp' then w.sent_at else c.published_at end,
               'external_url', c.external_url,
               'error', case when c.channel = 'whatsapp' and c.status = 'published' then w.last_error else c.last_error end
             ) as x
        from campaign_posts c
        left join whatsapp_posts w on c.channel = 'whatsapp' and w.dedupe_key = 'pub-' || replace(c.id::text, '-', '')
       where (pkg is not null and c.package_id = pkg) or (pkg is null and c.dedupe_key = p_dedupe_key)
    ) s;
  if pkg is null and jsonb_array_length(items) = 0 then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  return json_build_object('items', items);
end $$;

revoke all on function public.automation_publication_dispatch(uuid, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.automation_publication_dispatch(uuid, text, text, text, timestamptz) to service_role;
revoke all on function public.automation_publication_status(text, text) from public, anon, authenticated;
grant execute on function public.automation_publication_status(text, text) to service_role;
