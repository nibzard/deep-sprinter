-- The time at which the store received each run, on the clock of the store (src/persistence/postgres/runs.ts).
-- The store measures the time of a run on its own clock, and it writes the time of each stage on the clock of the
-- process that made the run. It needs the instant of the receipt on its own clock for that change of clock.
-- A run from before has the time of its creation here, so the store writes the times of that run as it did before.
alter table research_runs add column received_at timestamptz;

update research_runs set received_at = created_at;

alter table research_runs alter column received_at set default clock_timestamp();
alter table research_runs alter column received_at set not null;
