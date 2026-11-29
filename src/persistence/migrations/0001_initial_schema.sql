-- Deep Sprinter: the storage model of spec.md §8.1.
--
-- Rules of this schema:
-- - Each table has `owner_id`. The pair (run_id, owner_id) is a foreign key to research_runs (id, owner_id), so a
--   child row always names the owner of its run.
-- - A column that stores a public value has the limit of `CONTRACT_LIMITS` (src/service/validation/limits.ts) in
--   characters. PostgreSQL counts one Unicode code point as one character.
-- - An index key holds no long text. It holds the SHA-256 hash of the text, because an index row has a limit in
--   bytes and a text at its limit can be above that limit. The repository computes each hash, and a check constraint
--   makes the database refuse a hash that is not the hash of the text of its row.
-- - The unique keys of the evidence are the keys of the evidence domain (src/research/evidence): a source by its
--   identifier and by its canonical URL with its content hash, a passage by its source, its page and its normalized
--   text, and a raw candidate claim by its branch and the key of its content.

create table research_runs (
  id varchar(128) primary key,
  owner_id varchar(128) not null,
  status varchar(16) not null
    check (status in ('queued', 'researching', 'synthesizing', 'verifying', 'completed', 'partial', 'failed', 'cancelled')),
  topic varchar(4000) not null,
  mode varchar(8) not null check (mode in ('fast', 'deep')),
  optimize_for varchar(8) not null check (optimize_for in ('latency', 'balanced', 'quality')),
  report_writer_mode varchar(8) not null check (report_writer_mode in ('default', 'sota')),
  requested_limits jsonb not null check (jsonb_typeof(requested_limits) = 'object'),
  configuration jsonb not null check (jsonb_typeof(configuration) = 'object'),
  stop_reason varchar(24)
    check (stop_reason is null or stop_reason in ('sufficient', 'low_expected_value', 'deadline', 'budget', 'user_finalize', 'degraded')),
  finalize_requested boolean not null default false,
  retry_of_run_id varchar(128) references research_runs (id) on delete set null,
  idempotency_key varchar(255) not null,
  request_hash varchar(128) not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  -- The last event sequence that the run allocated. `seq` of research_run_events counts from it.
  event_seq bigint not null default 0 check (event_seq >= 0),
  -- The last completion sequence that the run allocated. `result_seq` of research_run_tasks counts from it.
  result_seq bigint not null default 0 check (result_seq >= 0),
  -- The reconciliation cursor of the coordinator (spec.md §7.1). `spike_runs` of the spike is the model:
  -- `coordinator_cursor` is the last completion sequence that the coordinator applied.
  coordinator_cursor bigint not null default 0 check (coordinator_cursor >= 0),
  coordinator_wake_generation integer not null default 0 check (coordinator_wake_generation >= 0),
  coordinator_epoch integer not null default 0 check (coordinator_epoch >= 0),
  coordinator_status varchar(16) not null default 'active'
    check (coordinator_status in ('active', 'completed', 'deadline')),
  coordinator_deadline_at timestamptz,
  constraint research_runs_id_owner unique (id, owner_id),
  constraint research_runs_idempotency unique (owner_id, idempotency_key)
);

create index research_runs_owner_list on research_runs (owner_id, created_at desc, id desc);

-- The public events of a run (spec.md §8.2). `seq` counts from 1 in each run. The run row allocates it under its row
-- lock, so a lower sequence always commits before a higher one, and a reader with `seq > cursor` misses no event.
create table research_run_events (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  seq bigint not null check (seq >= 1),
  event_type varchar(32) generated always as (payload ->> 'type') stored,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null,
  primary key (run_id, seq),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

-- The durable intent of one unit of work (spec.md §7.1). `task_key` is stable: a retry of the same work finds the
-- same record. `input` is the data that the work needs. It has no prompt and no secret.
-- `result_seq` is the order of the completions of the run; the coordinator cursor counts in it.
create table research_run_tasks (
  id bigint generated always as identity,
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  task_type varchar(64) not null,
  task_key text not null,
  attempt integer not null default 1 check (attempt >= 1),
  state varchar(16) not null default 'intended'
    check (state in ('intended', 'queued', 'running', 'succeeded', 'failed', 'cancelled')),
  -- A queue name of Absurd 0.5.1 has at most 57 bytes.
  queue_name varchar(57),
  absurd_task_id varchar(128),
  input jsonb check (input is null or jsonb_typeof(input) = 'object'),
  result jsonb check (result is null or jsonb_typeof(result) = 'object'),
  error jsonb check (error is null or jsonb_typeof(error) = 'object'),
  result_seq bigint check (result_seq >= 1),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  started_at timestamptz,
  completed_at timestamptz,
  primary key (run_id, id),
  constraint research_run_tasks_key unique (run_id, task_key),
  constraint research_run_tasks_result unique (run_id, result_seq),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

create index research_run_tasks_state on research_run_tasks (owner_id, run_id, state);

-- `dossier`: the frozen dossier, internal. `report_draft`: one draft of the report. `report`: the final Markdown.
-- `markdown` has the limit of a report in characters, also for the text of a draft.
create table research_artifacts (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  kind varchar(16) not null check (kind in ('dossier', 'report_draft', 'report')),
  version integer not null check (version >= 1),
  id varchar(128) not null,
  markdown varchar(200000),
  verification_status varchar(8) check (verification_status is null or verification_status in ('verified', 'partial')),
  revised boolean,
  content jsonb check (content is null or jsonb_typeof(content) = 'object'),
  created_at timestamptz not null,
  primary key (run_id, kind, version),
  constraint research_artifacts_id unique (run_id, kind, id),
  constraint research_artifacts_markdown check ((kind = 'dossier') = (markdown is null)),
  constraint research_artifacts_content check (kind = 'report' or content is not null),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

-- A run has one frozen dossier.
create unique index research_artifacts_dossier on research_artifacts (run_id) where kind = 'dossier';

-- The state of the evidence ledger of a run that is not a record of its own (src/research/evidence/types.ts).
create table evidence_ledgers (
  run_id varchar(128) primary key,
  owner_id varchar(128) not null,
  question varchar(4000) not null,
  reference_time text not null,
  ranking jsonb not null check (jsonb_typeof(ranking) = 'object'),
  plan jsonb check (plan is null or jsonb_typeof(plan) = 'object'),
  pending boolean not null,
  contradiction_groups jsonb not null check (jsonb_typeof(contradiction_groups) = 'array'),
  coverage jsonb not null check (jsonb_typeof(coverage) = 'array'),
  unresolved jsonb not null check (jsonb_typeof(unresolved) = 'array'),
  rankings jsonb not null check (jsonb_typeof(rankings) = 'array'),
  card_versions jsonb not null check (jsonb_typeof(card_versions) = 'object'),
  updated_at timestamptz not null,
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

-- The identifiers of the batches that the ledger applied, in that order.
create table evidence_batches (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  id varchar(128) not null,
  received_at timestamptz not null default clock_timestamp(),
  primary key (run_id, id),
  unique (run_id, position),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

-- `position` is the order in which the ledger accepted the sources. The citation identifiers `S1`, `S2` and so on
-- of a frozen dossier follow it.
create table source_snapshots (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  id varchar(128) not null,
  url varchar(2048) not null,
  canonical_url varchar(2048) not null,
  canonical_url_hash text not null,
  title varchar(300) not null,
  retrieved_at text not null,
  published_at text,
  provider varchar(16) not null
    check (provider in ('parallel', 'exa', 'steel', 'direct', 'fixture', 'local_corpus')),
  capture_type varchar(16) not null check (capture_type in ('search_excerpt', 'full_content')),
  content_hash varchar(128) not null,
  content_ref varchar(1024) not null,
  independence_group varchar(200),
  primary key (run_id, id),
  unique (run_id, position),
  constraint source_snapshots_content unique (run_id, canonical_url_hash, content_hash),
  constraint source_snapshots_hash
    check (canonical_url_hash = encode(sha256(convert_to(canonical_url, 'UTF8')), 'hex')),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

create index source_snapshots_canonical_url on source_snapshots (canonical_url_hash);
create index source_snapshots_content_hash on source_snapshots (content_hash);

-- The captured content of a source. The content of one capture has a limit in bytes, so that the table stays small.
create table source_contents (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  source_id varchar(128) not null,
  content text not null,
  stored_at timestamptz not null default clock_timestamp(),
  primary key (run_id, source_id),
  constraint source_contents_size check (octet_length(content) <= 1048576),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade,
  foreign key (run_id, source_id) references source_snapshots (run_id, id) on delete cascade
);

create table evidence_passages (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  id varchar(128) not null,
  source_id varchar(128) not null,
  text varchar(1000) not null,
  -- `normalizeClaimText(text)` of the evidence domain. The domain computes it, because SQL has no equal rule.
  normalized_text text not null,
  text_hash text not null,
  page_number bigint check (page_number >= 0),
  start_offset bigint check (start_offset >= 0),
  end_offset bigint check (end_offset >= 0),
  primary key (run_id, id),
  unique (run_id, position),
  constraint evidence_passages_hash check (text_hash = encode(sha256(convert_to(normalized_text, 'UTF8')), 'hex')),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade,
  foreign key (run_id, source_id) references source_snapshots (run_id, id) on delete cascade
);

-- The key of a passage in the ledger: its source, its page and its normalized text. A passage without a page has the
-- page -1 in this index, so that it is not the same as a passage of page 0.
create unique index evidence_passages_key on evidence_passages (run_id, source_id, coalesce(page_number, -1), text_hash);

-- A raw candidate claim that a branch worker stated, before the consolidation (spec.md §8.1 has no table for it).
-- `content_key` is the key of the content of the candidate claim as the ledger computes it, as JSON text: the
-- normalized text, the kind, the required questions, the qualifiers, `asOf`, and the evidence with the passage and
-- the relation. It is text and not JSONB, because the hash is the hash of this exact text.
create table evidence_candidates (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  id varchar(128) not null,
  batch_id varchar(128) not null,
  branch_id varchar(128) not null,
  text varchar(1000) not null,
  kind varchar(16) not null check (kind in ('fact', 'estimate', 'inference', 'hypothesis')),
  required_question_ids jsonb not null check (jsonb_typeof(required_question_ids) = 'array'),
  qualifiers jsonb check (qualifiers is null or jsonb_typeof(qualifiers) = 'array'),
  as_of varchar(100),
  content_key text not null,
  key_hash text not null,
  primary key (run_id, id),
  unique (run_id, position),
  -- A branch stores a candidate claim once.
  constraint evidence_candidates_key unique (run_id, branch_id, key_hash),
  constraint evidence_candidates_hash check (key_hash = encode(sha256(convert_to(content_key, 'UTF8')), 'hex')),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade,
  foreign key (run_id, batch_id) references evidence_batches (run_id, id) on delete cascade
);

-- The evidence of a raw candidate claim.
create table candidate_evidence_links (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  candidate_id varchar(128) not null,
  passage_id varchar(128) not null,
  relation varchar(16) not null check (relation in ('supports', 'contradicts', 'insufficient')),
  position integer not null check (position >= 1),
  source_tier varchar(16)
    check (source_tier is null or source_tier in ('primary', 'secondary', 'blog', 'forum', 'unreliable')),
  judgment jsonb check (judgment is null or jsonb_typeof(judgment) = 'object'),
  primary key (run_id, candidate_id, passage_id, relation),
  unique (run_id, candidate_id, position),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade,
  foreign key (run_id, candidate_id) references evidence_candidates (run_id, id) on delete cascade,
  foreign key (run_id, passage_id) references evidence_passages (run_id, id) on delete cascade
);

create index candidate_evidence_links_passage on candidate_evidence_links (run_id, passage_id);

-- A canonical claim after the consolidation. The version increases by 1 when the content changes.
create table research_claims (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  id varchar(128) not null,
  version integer not null check (version >= 1),
  text varchar(1000) not null,
  normalized_text text not null,
  text_hash text not null,
  kind varchar(16) not null check (kind in ('fact', 'estimate', 'inference', 'hypothesis')),
  status varchar(16) not null check (status in ('open', 'supported', 'contested', 'refuted')),
  required_question_ids jsonb not null check (jsonb_typeof(required_question_ids) = 'array'),
  branch_ids jsonb not null check (jsonb_typeof(branch_ids) = 'array'),
  evidence_ids jsonb not null check (jsonb_typeof(evidence_ids) = 'array'),
  qualifiers jsonb check (qualifiers is null or jsonb_typeof(qualifiers) = 'array'),
  as_of varchar(100),
  independent_corroboration integer check (independent_corroboration is null or independent_corroboration >= 0),
  contradiction_group_ids jsonb
    check (contradiction_group_ids is null or jsonb_typeof(contradiction_group_ids) = 'array'),
  primary key (run_id, id),
  unique (run_id, position),
  -- A claim is its normalized text: a run has one canonical claim for each normalized text.
  constraint research_claims_text unique (run_id, text_hash),
  constraint research_claims_hash check (text_hash = encode(sha256(convert_to(normalized_text, 'UTF8')), 'hex')),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

create table claim_evidence_links (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  claim_id varchar(128) not null,
  passage_id varchar(128) not null,
  relation varchar(16) not null check (relation in ('supports', 'contradicts', 'insufficient')),
  source_tier varchar(16)
    check (source_tier is null or source_tier in ('primary', 'secondary', 'blog', 'forum', 'unreliable')),
  judgment jsonb check (judgment is null or jsonb_typeof(judgment) = 'object'),
  candidate_ids jsonb check (candidate_ids is null or jsonb_typeof(candidate_ids) = 'array'),
  primary key (run_id, claim_id, passage_id, relation),
  unique (run_id, position),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade,
  foreign key (run_id, claim_id) references research_claims (run_id, id) on delete cascade,
  foreign key (run_id, passage_id) references evidence_passages (run_id, id) on delete cascade
);

-- The primary key answers which passages a claim has. This index answers which claims a passage has.
create index claim_evidence_links_passage on claim_evidence_links (run_id, passage_id);

-- A finding card of the last consolidation, as the domain made it. `position` is the order of the rank.
create table finding_cards (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  position integer not null check (position >= 1),
  id varchar(128) not null,
  card jsonb not null check (jsonb_typeof(card) = 'object'),
  primary key (run_id, id),
  unique (run_id, position),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

-- The order in which the attempts started, over all runs.
create sequence provider_attempt_seq;

-- One call of an adapter to a provider (src/providers/attempt-ledger.ts stores its record here).
-- `start_seq` gives the order in which the attempts started. The repository reads the sequence and makes the
-- identifier `att_<number>` of it, as the ledger of one process does.
create table provider_attempts (
  run_id varchar(128) not null,
  owner_id varchar(128) not null,
  id varchar(128) not null,
  task_id varchar(128) not null,
  trace_id varchar(128) not null,
  reservation_id varchar(128) not null,
  provider text not null,
  model text,
  operation varchar(16) not null
    check (operation in ('search', 'extract', 'plan', 'extract_claims', 'analyze', 'classify', 'judge', 'score')),
  status varchar(16) not null check (status in ('pending', 'succeeded', 'failed')),
  start_seq bigint not null default nextval('provider_attempt_seq'),
  started_at_ms bigint not null,
  deadline_ms bigint not null,
  timeout_ms bigint not null,
  ended_at_ms bigint,
  duration_ms bigint,
  reservation jsonb not null check (jsonb_typeof(reservation) = 'object'),
  usage jsonb check (usage is null or jsonb_typeof(usage) = 'object'),
  charge jsonb check (charge is null or jsonb_typeof(charge) = 'object'),
  error jsonb check (error is null or jsonb_typeof(error) = 'object'),
  recorded_at timestamptz not null default clock_timestamp(),
  -- The identifier of an attempt is unique over all runs.
  primary key (run_id, id),
  constraint provider_attempts_id unique (id),
  constraint provider_attempts_start unique (start_seq),
  foreign key (run_id, owner_id) references research_runs (id, owner_id) on delete cascade
);

create index provider_attempts_run on provider_attempts (owner_id, run_id, start_seq);
create index provider_attempts_task on provider_attempts (run_id, task_id);
