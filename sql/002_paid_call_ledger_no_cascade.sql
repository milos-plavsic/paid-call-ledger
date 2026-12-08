alter table if exists paid_call_ledger_events
  drop constraint if exists paid_call_ledger_events_ledger_key_fkey;

alter table if exists paid_call_ledger_events
  add constraint paid_call_ledger_events_ledger_key_fkey
  foreign key (ledger_key) references paid_call_ledger_heads(ledger_key)
  on delete restrict;
