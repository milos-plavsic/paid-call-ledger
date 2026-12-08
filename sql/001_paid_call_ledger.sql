create table if not exists paid_call_ledger_heads (
  ledger_key text primary key,
  ledger_id text,
  currency char(3),
  sequence bigint not null default 0 check (sequence >= 0),
  head_hash char(64) not null,
  updated_at timestamptz not null default now()
);

create table if not exists paid_call_ledger_events (
  ledger_key text not null constraint paid_call_ledger_events_ledger_key_fkey references paid_call_ledger_heads(ledger_key) on delete restrict,
  sequence bigint not null check (sequence > 0),
  previous_hash char(64) not null,
  event_hash char(64) not null,
  event jsonb not null,
  recorded_at timestamptz not null default now(),
  primary key (ledger_key, sequence),
  unique (ledger_key, event_hash)
);

create index if not exists paid_call_ledger_events_recorded_at_idx
  on paid_call_ledger_events (ledger_key, recorded_at);
