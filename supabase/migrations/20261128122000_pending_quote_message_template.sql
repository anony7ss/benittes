alter table public.whatsapp_bot_session
  alter column auto_quote_message_template set default
    'Olá, {{nome}}! Aqui é da {{oficina}}. Preparamos o {{servico}} para {{veiculo}} no valor de {{valor}}. Status: *PENDENTE DE APROVAÇÃO*. Para aprovar, responda *APROVAR*. Para recusar, responda *RECUSAR*.';

update public.whatsapp_bot_session
set auto_quote_message_template =
  'Olá, {{nome}}! Aqui é da {{oficina}}. Preparamos o {{servico}} para {{veiculo}} no valor de {{valor}}. Status: *PENDENTE DE APROVAÇÃO*. Para aprovar, responda *APROVAR*. Para recusar, responda *RECUSAR*.'
where id = 'default'
  and auto_quote_message_template =
    'Olá, {{nome}}! Aqui é da {{oficina}}. Preparamos o orçamento {{servico}} para {{veiculo}} no valor de {{valor}}. Você aprova a execução? Responda Aprovar ou Recusar.';
