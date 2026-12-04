-- The verdicts that judges made on the claims of a run (src/research/evidence/verdicts.ts). The ledger appends them.
alter table evidence_ledgers add column verdicts jsonb not null default '[]'::jsonb check (jsonb_typeof(verdicts) = 'array');
