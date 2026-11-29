drop function if exists public.process_whatsapp_quote_response(uuid, text, jsonb, jsonb);

create or replace function public.respond_to_whatsapp_quote(
  p_quote_id uuid,
  p_phone text,
  p_decision text,
  p_reason text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_quote public.quotes%rowtype;
  v_order public.work_orders%rowtype;
  v_phone text := pg_catalog.regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
  v_quote_phone text;
  v_phone_domestic text;
  v_quote_domestic text;
  v_phone_alternate text;
  v_quote_alternate text;
  v_approval text;
  v_terminal text;
  v_create_order boolean := true;
  v_items jsonb;
  v_item jsonb;
  v_details jsonb;
  v_work_order_details jsonb;
  v_unit_price numeric;
  v_valid_items boolean := true;
  v_already_processed boolean := false;
begin
  if p_decision not in ('aprovado', 'recusado') then
    raise exception 'invalid quote decision' using errcode = '22023';
  end if;

  if pg_catalog.length(v_phone) < 10 or pg_catalog.length(v_phone) > 15 then
    return pg_catalog.jsonb_build_object('ok', false, 'not_found', true);
  end if;

  select * into v_quote
    from public.quotes
   where id = p_quote_id
   for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'not_found', true);
  end if;

  v_quote_phone := pg_catalog.regexp_replace(coalesce(v_quote.phone, ''), '[^0-9]', '', 'g');
  v_phone_domestic := case when pg_catalog.left(v_phone, 2) = '55' then pg_catalog.substr(v_phone, 3) else v_phone end;
  v_quote_domestic := case when pg_catalog.left(v_quote_phone, 2) = '55' then pg_catalog.substr(v_quote_phone, 3) else v_quote_phone end;
  if pg_catalog.length(v_phone_domestic) = 11 and pg_catalog.substr(v_phone_domestic, 3, 1) = '9' then
    v_phone_alternate := pg_catalog.substr(v_phone_domestic, 1, 2) || pg_catalog.substr(v_phone_domestic, 4);
  elsif pg_catalog.length(v_phone_domestic) = 10 then
    v_phone_alternate := pg_catalog.substr(v_phone_domestic, 1, 2) || '9' || pg_catalog.substr(v_phone_domestic, 3);
  end if;
  if pg_catalog.length(v_quote_domestic) = 11 and pg_catalog.substr(v_quote_domestic, 3, 1) = '9' then
    v_quote_alternate := pg_catalog.substr(v_quote_domestic, 1, 2) || pg_catalog.substr(v_quote_domestic, 4);
  elsif pg_catalog.length(v_quote_domestic) = 10 then
    v_quote_alternate := pg_catalog.substr(v_quote_domestic, 1, 2) || '9' || pg_catalog.substr(v_quote_domestic, 3);
  end if;
  if v_quote_domestic is distinct from v_phone_domestic
     and v_quote_domestic is distinct from v_phone_alternate
     and v_phone_domestic is distinct from v_quote_alternate then
    return pg_catalog.jsonb_build_object('ok', false, 'not_found', true);
  end if;

  v_approval := pg_catalog.lower(pg_catalog.btrim(coalesce(v_quote.details ->> 'aprovacao', 'pendente')));
  if v_approval = 'recusado' or v_quote.status = 'cancelado' then
    v_terminal := 'recusado';
  elsif v_approval = 'aprovado' or v_quote.status = 'concluido' then
    v_terminal := 'aprovado';
  end if;

  if v_terminal is not null then
    if v_terminal <> p_decision then
      return pg_catalog.jsonb_build_object('ok', false, 'conflict', true, 'decision', v_terminal);
    end if;
    v_already_processed := true;
  elsif v_quote.status <> 'aguardando' then
    return pg_catalog.jsonb_build_object('ok', false, 'not_pending', true);
  end if;

  if v_quote.valid_until is not null
     and v_quote.valid_until < (pg_catalog.now() at time zone 'America/Sao_Paulo')::date then
    return pg_catalog.jsonb_build_object('ok', false, 'expired', true);
  end if;

  if p_decision = 'aprovado' then
    if coalesce(v_quote.total, 0) <= 0 then
      return pg_catalog.jsonb_build_object('ok', false, 'invalid_price', true);
    end if;
    v_items := coalesce(v_quote.details -> 'items', '[]'::jsonb);
    if pg_catalog.jsonb_typeof(v_items) = 'array' then
      for v_item in select value from pg_catalog.jsonb_array_elements(v_items) as items(value) loop
        if v_item ->> 'approved' is distinct from 'false' then
          if coalesce(v_item ->> 'name', '') = ''
             or coalesce(v_item ->> 'unit_price', '') !~ '^[0-9]+(\.[0-9]+)?$' then
            v_valid_items := false;
            exit;
          end if;
          v_unit_price := (v_item ->> 'unit_price')::numeric;
          if v_unit_price <= 0 then
            v_valid_items := false;
            exit;
          end if;
        end if;
      end loop;
    elsif v_items is not null and v_items <> 'null'::jsonb then
      v_valid_items := false;
    end if;
    if not v_valid_items then
      return pg_catalog.jsonb_build_object('ok', false, 'invalid_price', true);
    end if;
  end if;

  if not v_already_processed then
    v_details := coalesce(v_quote.details, '{}'::jsonb)
      || pg_catalog.jsonb_build_object(
        'aprovacao', p_decision,
        'respondido_via', 'whatsapp',
        case when p_decision = 'aprovado' then 'aprovado_em' else 'recusado_em' end,
        (pg_catalog.now() at time zone 'America/Sao_Paulo')::date::text,
        case when p_decision = 'aprovado' then 'aprovado_via' else 'recusado_via' end,
        'whatsapp'
      );
    if p_decision = 'recusado' and nullif(pg_catalog.btrim(coalesce(p_reason, '')), '') is not null then
      v_details := v_details || pg_catalog.jsonb_build_object('motivo_recusa', pg_catalog.left(pg_catalog.btrim(p_reason), 500));
    end if;

    update public.quotes
       set status = case when p_decision = 'aprovado' then 'concluido' else 'cancelado' end,
           details = v_details,
           updated_at = pg_catalog.now()
     where id = p_quote_id
     returning * into v_quote;
  else
    v_details := coalesce(v_quote.details, '{}'::jsonb);
  end if;

  if p_decision = 'aprovado' then
    select * into v_order
      from public.work_orders
     where quote_id = p_quote_id or details ->> 'orcamento_id' = p_quote_id::text
     order by (quote_id = p_quote_id) desc nulls last, created_at asc
     limit 1
     for update;

    select case
      when value -> 'details' ->> 'criar_os_automaticamente' in ('true', 'false')
        then (value -> 'details' ->> 'criar_os_automaticamente')::boolean
      else true
    end
      into v_create_order
      from public.workshop_settings
     where key = 'estabelecimento';
    v_create_order := coalesce(v_create_order, true);

    if v_order.id is null and v_create_order then
      v_work_order_details := coalesce(v_quote.details, '{}'::jsonb)
        || pg_catalog.jsonb_build_object(
          'aprovacao', 'aprovado',
          'aprovado_em', coalesce(v_quote.details ->> 'aprovado_em', (pg_catalog.now() at time zone 'America/Sao_Paulo')::date::text),
          'orcamento_id', v_quote.id::text,
          'origem', 'orcamento_aprovado',
          'price_pending', false
        );
      insert into public.work_orders (
        quote_id, client_id, vehicle_id, reference, notes, total, status,
        customer_name, phone, vehicle_plate, created_by, details
      ) values (
        v_quote.id, v_quote.client_id, v_quote.vehicle_id,
        pg_catalog.left(coalesce(nullif(pg_catalog.btrim(v_quote.reference), ''), 'Ordem de Serviço'), 80),
        v_quote.notes, v_quote.total, 'novo',
        v_quote.customer_name, v_quote.phone, v_quote.vehicle_plate, v_quote.created_by, v_work_order_details
      ) returning * into v_order;
    elsif v_order.id is not null and v_order.quote_id is null then
      update public.work_orders set quote_id = p_quote_id where id = v_order.id returning * into v_order;
    end if;

    if v_order.id is not null then
      v_details := coalesce(v_quote.details, '{}'::jsonb)
        || pg_catalog.jsonb_build_object('os_gerada', true, 'os_id', v_order.id::text,
          'os_gerada_em', coalesce(v_quote.details ->> 'os_gerada_em', (pg_catalog.now() at time zone 'America/Sao_Paulo')::date::text));
      update public.quotes set details = v_details, updated_at = pg_catalog.now() where id = p_quote_id returning * into v_quote;
    end if;
  end if;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'already_processed', v_already_processed,
    'quote', pg_catalog.jsonb_build_object(
      'id', v_quote.id,
      'reference', v_quote.reference,
      'status', v_quote.status,
      'total', v_quote.total,
      'vehicle_plate', v_quote.vehicle_plate,
      'details', v_quote.details
    ),
    'work_order', case when v_order.id is null then null else pg_catalog.jsonb_build_object('id', v_order.id, 'reference', v_order.reference) end,
    'work_order_disabled', p_decision = 'aprovado' and v_order.id is null and not v_create_order
  );
end;
$$;

revoke all on function public.respond_to_whatsapp_quote(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.respond_to_whatsapp_quote(uuid, text, text, text) to service_role;
