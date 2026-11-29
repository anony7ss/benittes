alter table public.whatsapp_messages
  add column if not exists bot_processed_at timestamptz;

-- Messages already in the inbox predate persistent bot deduplication. Treat
-- them as handled so a restart does not replay recent conversation history.
update public.whatsapp_messages
set bot_processed_at = coalesce(bot_processed_at, created_at)
where direction = 'incoming'
  and message_key is not null
  and bot_processed_at is null;

create index if not exists whatsapp_messages_unprocessed_inbound_key_idx
  on public.whatsapp_messages (message_key)
  where direction = 'incoming' and bot_processed_at is null;
