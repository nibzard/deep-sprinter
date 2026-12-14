# Operations

This page tells how to inspect a run, delete a run and apply a retention policy.

## Contents

- [Retention and deletion](#retention-and-deletion)

## Retention and deletion

A run holds its events, sources and captures, evidence, artifacts, drafts, tasks, provider attempts and successful responses, and the coordinator's research decisions. The database removes these records when the run is deleted.

```sh
bun run ops:inspect-run
bun run ops:inspect-run <run-id>
bun run ops:inspect-run <run-id> --full
```

The inspection command reads the database in `DATABASE_URL`. With a run ID it prints JSON with task outcomes, provider timing and errors, and the reasons that search branches were admitted, skipped, or delayed. Decision records are available for rounds run after the diagnostics migration. The full form includes report text, source captures, and stored provider answers. It is intended for local operator use and may contain private research content.

The member `summary` comes first in the JSON. It has the totals of the run, so that you do not sum the calls and the tasks:

- `summary.cost` has the calls of the run and their charge, as a whole and in `byOperation` for each operation. `knownUsd` is the sum of the charges that the providers stated and of the charges that an adapter estimated. `uncertainUsd` is the sum of the reservations of the calls that reached a provider and stated no charge, for example a call that timed out. The API states the same charge in `usage` of the run.
- `summary.evidence` has the passages and the claims of the branch tasks. `passages` is the sum of three counts. A model can read no passage of `unreadable`, because the ledger or the store refuses the capture of its source. No model read a passage of `aboveLimit`, because it was above the limit of passages of one extraction (`RESEARCH_<MODE>_EXTRACTION_PASSAGES`). The extractions read `read`. `stated` is the count of the claims that the extractions stated. `kept` is the count of the claims that quote a passage that the model read. `candidates` is the count of the claims that the ledger accepted. Each sum counts a value once for each task.

The result of each branch task in `tasks` states the same counts of the evidence in `reading`.

Two commands delete a run:

- The owner of the run sends `DELETE /v1/research-runs/{id}` with its key. The API answers `204`. A request without the key receives `401`. The API answers `404` for a run of another owner, and it deletes nothing.
- An operator runs `bun run ops:delete-run <run id>`. The command needs `DATABASE_URL`, and it deletes the run of each owner. It prints the identifier, the owner and the status of the run, and it exits with the status `0`. When the run does not exist, it prints `The operator command did not run. Run "<run id>" does not exist. The command deleted nothing.` and it exits with the status `1`.

The retention policy of a deployment has two optional variables. Each is a number of days, and an integer above 0:

- `RESEARCH_RUN_RETENTION_DAYS` is the longest age of a run that ended. A run ended when its status is `completed`, `partial`, `failed` or `cancelled`. The age of a run counts from its last change.
- `RESEARCH_SOURCE_RETENTION_DAYS` is the longest age of a captured content of a source. Only the content goes. The source stays as a record with its address, its title and the hash of its content, and the run stays with its events, its evidence and its report.

`bun run ops:retention` applies the policy one time. It reads `DATABASE_URL` and the two variables from the environment of the process. `bun run` also reads the `.env` file of the root directory, and a variable of the shell has priority.

```bash
# Apply the retention policy of the deployment: runs that ended 30 days ago, captures that are 7 days old
RESEARCH_RUN_RETENTION_DAYS=30 RESEARCH_SOURCE_RETENTION_DAYS=7 bun run ops:retention
```

- The command prints the number of the runs and of the captured contents that it deleted, and it exits with the status `0`.
- A run that is still active stays in each case.
- When the deployment states no duration, the command changes nothing. It prints `The operator command did not run. The deployment states no retention duration. Set RESEARCH_RUN_RETENTION_DAYS, RESEARCH_SOURCE_RETENTION_DAYS, or both.` and it exits with the status `1`.
- When a duration is not valid, the command changes nothing. The message names the variable, and the exit status is `1`.
- When the database lacks a migration, the command changes nothing. The message asks for `bun run db:migrate`.

The API and the worker do not delete on a schedule. Only the operator command applies the policy. Thus a deployment selects when its data goes: run `bun run ops:retention` from a scheduler, for example a job of cron or a timer of systemd. Without the two variables, a deployment keeps each run and each captured content.
