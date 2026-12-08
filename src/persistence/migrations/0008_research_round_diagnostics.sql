create table research_round_diagnostics (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  generation integer not null,
  recorded_at timestamptz not null,
  decisions jsonb not null,
  primary key (run_id, generation),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);
