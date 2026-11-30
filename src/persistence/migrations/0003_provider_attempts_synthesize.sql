-- T023: a call of a report writer records the operation `synthesize` (spec.md §7.1: the queue `research.synthesize`).
-- The constraint of `0001` admits eight operations, so the ledger of PostgreSQL refuses the attempt of a writer.
-- This migration replaces the constraint with one that admits nine operations.

alter table provider_attempts drop constraint provider_attempts_operation_check;

alter table provider_attempts
  add constraint provider_attempts_operation_check
  check (operation in ('search', 'extract', 'plan', 'extract_claims', 'analyze', 'classify', 'judge', 'score', 'synthesize'));
