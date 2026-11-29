-- Applies a WhatsApp quote decision and creates its work order as one transaction.
create or replace function public.process_whatsapp_quote_response(
  p_quote_id uuid,
  p_decision text,
  p_response_details jsonb,
  p_work_order_details jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quote public.quotes%rowtype;
  v_order public.work_orders%rowtype;
  v_create_order boolean := false;
  v_already_processed boolean := false;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if p_decision not in ('aprovado', 'recusado') then
    raise exception 'invalid quote decision' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_response_details, '{}'::jsonb)) <> 'object'
     or jsonb_typeof(coalesce(p_work_order_details, '{}'::jsonb)) <> 'object' then
    raise exception 'invalid quote response payload' using errcode = '22023';
  end if;

  select * into v_quote from public.quotes where id = p_quote_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'not_found', true);
  end if;

  v_already_processed := coalesce(v_quote.details ->> 'aprovacao', 'pendente') = p_decision;
  if not v_already_processed and coalesce(v_quote.details ->> 'aprovacao', 'pendente') <> 'pendente' then
    return jsonb_build_object('ok', false, 'conflict', true, 'status', v_quote.status);
  end if;

  if not v_already_processed then
    update public.quotes
       set status = case when p_decision = 'aprovado' then 'concluido' else 'cancelado' end,
           details = p_response_details,
           updated_at = now()
     where id = p_quote_id
     returning * into v_quote;
  end if;

  if p_decision = 'aprovado' then
    select * into v_order
      from public.work_orders
     where quote_id = p_quote_id or details ->> 'orcamento_id' = p_quote_id::text
     order by (quote_id = p_quote_id) desc nulls last, created_at asc
     limit 1 for update;
    select coalesce((value -> 'details' ->> 'criar_os_automaticamente')::boolean, true)
      into v_create_order from public.workshop_settings where key = 'estabelecimento';
    v_create_order := coalesce(v_create_order, true);
    if v_order.id is null and v_create_order then
      insert into public.work_orders (
        quote_id, client_id, vehicle_id, reference, notes, total, status,
        customer_name, phone, vehicle_plate, created_by, details
      ) values (
        v_quote.id, v_quote.client_id, v_quote.vehicle_id,
        left(coalesce(nullif(btrim(v_quote.reference), ''), 'Ordem de Serviço'), 80),
        v_quote.notes, v_quote.total, 'novo', v_quote.customer_name, v_quote.phone,
        v_quote.vehicle_plate, v_quote.created_by, p_work_order_details
      ) returning * into v_order;
    end if;
    if v_order.id is not null and v_order.quote_id is null then
      update public.work_orders set quote_id = p_quote_id where id = v_order.id returning * into v_order;
    end if;
    if v_order.id is not null and (v_quote.details ->> 'os_id') is distinct from v_order.id::text then
      v_quote.details := v_quote.details || jsonb_build_object(
        'os_gerada', true, 'os_id', v_order.id::text,
        'os_gerada_em', coalesce(v_quote.details ->> 'os_gerada_em', to_char(now() at time zone 'America/Sao_Paulo', 'YYYY-MM-DD'))
      );
      update public.quotes set details = v_quote.details, updated_at = now() where id = p_quote_id;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'already_processed', v_already_processed,
    'quote', jsonb_build_object('id', v_quote.id, 'status', v_quote.status, 'details', v_quote.details),
    'work_order', case when v_order.id is null then null else jsonb_build_object('id', v_order.id, 'reference', v_order.reference) end,
    'work_order_disabled', p_decision = 'aprovado' and v_order.id is null and not v_create_order
  );
end;
$$;

revoke all on function public.process_whatsapp_quote_response(uuid, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.process_whatsapp_quote_response(uuid, text, jsonb, jsonb) to service_role;
