create or replace function private.capture_work_order_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.work_order_events (
      work_order_id, work_order_reference, event_type, summary, to_status, total, actor_user_id
    ) values (
      new.id, new.reference, 'created', 'Ordem de serviço criada', new.status, new.total, auth.uid()
    );
    return new;
  elsif tg_op = 'DELETE' then
    -- Keep the audit event but do not reference the row being deleted.
    insert into public.work_order_events (
      work_order_id, work_order_reference, event_type, summary, from_status, total, actor_user_id
    ) values (
      null, old.reference, 'deleted', 'Ordem de serviço excluída', old.status, old.total, auth.uid()
    );
    return old;
  elsif old.status is distinct from new.status then
    insert into public.work_order_events (
      work_order_id, work_order_reference, event_type, summary, from_status, to_status, total, actor_user_id
    ) values (
      new.id, new.reference, 'status_changed', 'Etapa da ordem de serviço alterada', old.status, new.status, new.total, auth.uid()
    );
  elsif old.reference is distinct from new.reference
     or old.total is distinct from new.total
     or old.notes is distinct from new.notes
     or old.diagnosis is distinct from new.diagnosis
     or old.details is distinct from new.details then
    insert into public.work_order_events (
      work_order_id, work_order_reference, event_type, summary, from_status, to_status, total, actor_user_id
    ) values (
      new.id, new.reference, 'updated', 'Dados da ordem de serviço atualizados', old.status, new.status, new.total, auth.uid()
    );
    return new;
  end if;
  return new;
end;
$$;

revoke all on function private.capture_work_order_event() from public, anon, authenticated;
