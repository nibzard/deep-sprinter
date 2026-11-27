# Absurd coordinator spike

`absurd-coordinator.test.ts` runs a throwaway prototype of the coordinator that `spec.md` §7.1 describes. The coordinator is a parent task in Absurd. It sleeps until a worker completion or a deadline, applies each committed result once, and continues in a new task after a fixed number of waits. The prototype is not the product coordinator. The findings are in `learnings.md` under "Absurd coordinator spike".

## Requirements

- Bun 1.4.4 or later. The root `package.json` has `absurd-sdk` 0.5.1 and `pg` 8.23.1 as development dependencies.
- PostgreSQL server binaries on the machine, for example in `/usr/lib/postgresql/16/bin`. The test selects the newest version. Set `SPIKE_PG_BIN` to select a directory.
- Without server binaries, set `TEST_DATABASE_URL` to a local test server. The test refuses a server on another host, because it creates and drops a database there.
- No credential. The test spends nothing.

## Commands

Run the commands from the repository root.

1. Install: `bun install --frozen-lockfile`.
2. Typecheck: `./node_modules/.bin/tsc --noEmit -p spikes/absurd-coordinator/tsconfig.json`.
3. Test: `bun test spikes/absurd-coordinator`. A run takes about 22 seconds. `bun test` at the root also runs this file.
4. Start one coordinator process by hand: `bun run spikes/absurd-coordinator/lib/process.ts --database URL --run RUN_ID --worker-id NAME`. The process stops with exit code 0 when its run is terminal.

## Private database

The test uses a database that only it uses. The database name starts with `LOOPER_RESOURCE_PREFIX`, or with `absurd_spike_<pid>` when that variable is not set.

- Without `TEST_DATABASE_URL`, the test starts a throwaway PostgreSQL cluster under `SPIKE_TMPDIR`, `TMPDIR` or the system temporary directory. The cluster listens on a free port of `127.0.0.1`. The test stops the cluster and removes its directory at the end.
- With `TEST_DATABASE_URL`, the test creates the database `<prefix>_absurd` on that server and drops it at the end.
- The test applies `schema/absurd-0.5.1.sql` to the new database. That file is a copy of `sql/absurd.sql` at tag `0.5.1` of the Absurd repository, which uses the Apache-2.0 license. Apply it once to each database. A second application fails, because the file has plain `create function` statements.

When `LOOPER_RESOURCE_CLEANUP_FILE` is set, the test adds one block to that file before it creates each resource. Each block checks ownership and passes when its resource is gone.

## Protocol

The tables with the prefix `spike_` hold the application state. `spike_runs` holds the status, the reconciliation cursor and the wake generation.

A worker completion is one transaction:

1. Lock the run row with `for share`.
2. Allocate the result number. Read the wake generation.
3. Insert the result. Call `absurd.emit_event` with the event name `wake:<run ID>:<generation>`.

A coordinator round is one transaction:

1. Lock the run row with `for update`. Stop without a write when the epoch, the segment or the status of the run changed.
2. Apply each result with a number above the cursor. `spike_applied` has a primary key. `spike_effects` has no unique constraint, so only the transaction gives the exactly-once behavior.
3. Store the next wake generation and the new cursor in the same transaction. Then commit.
4. Wait for the event of the new generation with `ctx.awaitEvent`. The timeout is the time to the deadline.

Each invocation of the coordinator takes a new epoch before its first round. It changes the epoch and renews its Absurd lease in one transaction, with the row lock first. An invocation that lost its lease cannot commit an epoch change. A round writes only when the run row still has the epoch of its invocation.

After `handover_every` waits, a round spawns the next coordinator task with `bindToConnection`. The task and the segment change commit together. The key of the task is `coord:<run ID>:<segment>`, so a repeated spawn returns the same task.

The run uses two queues: `spike_c_<run ID>` for the coordinator and `spike_w_<run ID>` for the workers. A process cannot claim the task of another run. The product will use shared queues.

## Tests

`lib/invariants.ts` checks these rules after each kill and at the end of each run:

- A result is applied only when it signaled while the run was active.
- Each applied result has exactly one apply effect.
- No completion is lost. The round of a generation reads each result that signaled that generation.
- The cursor passes no result without an apply.
- The generations form one chain.
- The run is terminal exactly once.
- A coordinator task waits at most `handover_every` times.

| Group | What it shows |
| --- | --- |
| Crash and restart | The test kills the process with SIGKILL at each forced point, then starts a new process. Each committed result applies once, and each run reaches a terminal state. One scenario uses real worker tasks that sleep in Absurd. |
| An invocation that lost its claim | A second process takes over the run in three states of the first process. The stopped invocation writes nothing after the take-over. |
| Wake-up protocol | A completion in the read window of a round waits for the publish. A negative control without the row lock loses its signal and applies the result at the deadline. Five completions of one wait coalesce into one wake. The coordinator wakes on the deadline without an event. |
| Replay history | The checkpoint rows that each wake loads, for three coordinator styles. |
| Absurd primitives | A task spawn shares the transaction of an application write. A rollback leaves no task. A repeated key returns the first task and ignores the new parameters. An event keeps the payload of its first emit. |

The forced points are the values of `--hold POINT@N`. The process stops at the Nth pass of the point in that process. It writes a mark row and waits up to 8 seconds for the test.

| Forced point | Where the process stops |
| --- | --- |
| `apply.before-commit` | Before the commit of a round that applies a result |
| `apply.after-commit` | After that commit and before the wait |
| `replay` | At the entry of the second and each later invocation of a process |
| `round.before-publish` | After the round read the results, before it stores the next generation |
| `finalize.before-commit`, `finalize.after-commit` | Before and after the commit of the terminal round |
| `handover.before-commit`, `handover.after-commit` | Before and after the commit of the round that starts the next coordinator task |
| `epoch.before-heartbeat` | After the epoch change of an invocation, before the invocation renews its lease |

## Results of 2026-11-27

The test prints these tables. One run on a local PostgreSQL 16 cluster gave these values.

Replay history. The run has 25 results, so the coordinator waits 24 times after its start round.

| Style | Waits in one task | Coordinator tasks | Rows that the last wake loads | Rows loaded in total |
| --- | --- | ---: | ---: | ---: |
| `loop`: one task, each round and each wait in `ctx.step` | Not limited | 1 | 74 | 950 |
| `single`: one task, a plain wait after each round | Not limited | 1 | 25 | 325 |
| `bounded`: a new task after 4 waits | 4 | 7 | 4 | 61 |

Timing. The claim timeout is 2 seconds and the poll interval is 0.1 second.

| Measurement | Value |
| --- | --- |
| Kill of the process to the first entry of the restarted process | 2.17 to 2.20 seconds |
| Same, when the next coordinator task is pending after a continuation | 0.05 to 0.06 seconds |
| Commit of a completion to the round that applies it, mean | 0.10 seconds |
| Deadline to the terminal round | 0.07 seconds |

## What the spike does not cover

- Shared queues with runs of other coordinators.
- More than two processes for one run.
- A long run with many results, and the removal of old event rows.
- The cancellation of a coordinator task.
