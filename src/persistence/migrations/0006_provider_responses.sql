-- T048: the successful answer of a provider call (spec.md §7.1: "cache reusable successful responses").
-- A repeated delivery of the task of the call gets the answer of the first delivery, so the adapter sends no request.
-- The key of the call is the hash of its adapter, of its operation and of its request. The first answer of a key in
-- a task is the one that stays: a second insert with the same key changes nothing.
create table provider_responses (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  task_id varchar(128) not null,
  response_key char(64) not null,
  attempt_id varchar(128) not null,
  answer jsonb not null,
  stored_at_ms bigint not null,
  primary key (run_id, task_id, response_key),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade,
  foreign key (run_id, attempt_id) references provider_attempts (run_id, id) on delete cascade
);

create index provider_responses_task on provider_responses (owner_id, run_id, task_id);

-- The intended tasks have a page of their own in the reconciler (src/worker/reconcile.ts). Records that are queued
-- or running do not hide an intent that waits for its queue.
create index research_run_tasks_intended on research_run_tasks (created_at, id) where state = 'intended';
