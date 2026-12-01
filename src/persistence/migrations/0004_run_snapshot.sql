alter table research_runs add column stage_starts jsonb not null default '{}';

create index research_run_events_by_type
  on research_run_events (run_id, event_type, seq);

alter table provider_attempts add column budget_claimed boolean;

create unique index provider_attempts_budget_reservation
  on provider_attempts (run_id, reservation_id) where budget_claimed is not null;
