# Absurd coordinator spike

`absurd-coordinator.test.ts` runs a throwaway prototype of the coordinator that `spec.md` §7.1 describes. The coordinator is a parent task in Absurd. It sleeps until a worker completion or a deadline, applies each committed result once, and continues in a new task after a fixed number of waits. The prototype is not the product coordinator. The findings are in `learnings.md` under "Absurd coordinator spike".

## Requirements

- Bun 1.4.4 or later. The root `package.json` has `absurd-sdk` 0.5.1 and `pg` 8.23.1 as development dependencies.
- A PostgreSQL server for the private database of the test. The test needs one of these:
  - `TEST_DATABASE_URL` names a server on the same machine, for example the compose database of the quickstart in `README.md`. `bun run test` reads the variable from the `.env` file. The test needs no PostgreSQL installation on the machine. The variable has priority over the server binaries.
  - PostgreSQL server binaries on the machine, for example in `/usr/lib/postgresql/16/bin`. The test selects the newest version. Set `SPIKE_PG_BIN` to select a directory.
- The test refuses a server on another host, because it creates and drops a database there. It reads the host with `pg`, so the `host` parameter of the URL and `PGHOST` cannot point to another host.
- No credential of a paid service. The test spends nothing.

## Commands

Run the commands from the repository root.

1. Install: `bun install --frozen-lockfile`.
2. Typecheck: `./node_modules/.bin/tsc --noEmit -p spikes/absurd-coordinator/tsconfig.json`. `bun run typecheck` at the root also checks the files of this directory.
3. Test: `bun test spikes/absurd-coordinator`. With `TEST_DATABASE_URL` set, the tests use that server, for example `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/deep_sprinter bun test spikes/absurd-coordinator`. A run took about 50 seconds, with a server and when each file starts its own cluster (four runs on 2026-12-02: 49.31 to 52.46 seconds). `testing/repair.test.ts` came on 2026-12-05, and the run took 84.83 seconds when each file starts its own cluster (65 tests in 4 files). `bun run test` at the root also runs these files.
4. Start one coordinator process by hand: `bun run spikes/absurd-coordinator/lib/process.ts --database URL --run RUN_ID --worker-id NAME`. The process stops with exit code 0 when its run is terminal.

## Private database

Each test file uses a database that only it uses. The database name starts with `LOOPER_RESOURCE_PREFIX`, or with `absurd_spike_<pid>` when that variable is not set.

- Without `TEST_DATABASE_URL`, each test file starts a throwaway PostgreSQL cluster under `SPIKE_TMPDIR`, `TMPDIR` or the system temporary directory. The cluster listens on a free port of `127.0.0.1` and has no Unix socket, so its directory can have a long path. (A Unix socket path has a limit of 107 bytes.) A supervisor process owns the postmaster of the cluster: `testing/pg-supervisor.ts`. To stop the cluster, the supervisor sends SIGINT to the postmaster, which is the fast shutdown of PostgreSQL. When the postmaster does not stop in `STOP_MS`, the supervisor sends SIGKILL to its process group. After the end of the postmaster, the supervisor sends SIGKILL to each process of the cluster that stays. A process of the cluster is in the group of the postmaster, or it has the directory of the cluster as its working directory. The second rule reaches the child processes of PostgreSQL, because each of them is in a session of its own. Then the supervisor removes the directory of the cluster. The supervisor also stops the cluster and removes its directory when a test ends at its limit, because Bun sends SIGTERM to the supervisor then. It does the same when Bun exits before the body of a test ends, because the connection between the helper and the supervisor ends then. So no block `finally` of the test is necessary. When the cluster does not start, the error has the last lines of the log of the postmaster. When a statement fails after the cluster starts, the helper reports the error of the statement.
- `STOP_MS` in `testing/pg.ts` is 10000 ms. It is the time that the supervisor gives to the fast shutdown of a throwaway cluster. The stop of a cluster that has no load takes a fraction of a second. A cluster that does not stop in that time ends by SIGKILL.
- With `TEST_DATABASE_URL`, each test file creates its database on that server and drops it at the end. `absurd-coordinator.test.ts` uses `<prefix>_absurd`. `testing/pg.test.ts` uses `<prefix>_harness`, and its checks use `<prefix>_probe` and `<prefix>_sessions`. A cluster that replaces the cluster of `testing/pg.test.ts` has the name `<prefix>_harness-again-N`, and the checks of the clients use `<prefix>_cut-create`, `<prefix>_cut-close`, `<prefix>_cut-schema` and `<prefix>_cut-entry`. `testing/repair.test.ts` uses `<prefix>_repair_check` for the server of one check, and its fixture uses `<prefix>_repair`. A cluster that replaces a cluster of the fixture has the name `<prefix>_repair-again-N`.
- PostgreSQL 15 and later create the database with the strategy `wal_log`. The server writes the template database to the write-ahead log, and it copies no file. A server before 15 has no strategy and copies the files.
- Each `drop database` of a database that exists forces a checkpoint of the server, and the statement waits for the end of that checkpoint. A stall of the disk of the machine makes that wait long: one checkpoint took 32.019 seconds on 2026-11-28. So a test or a hook adds 60 seconds to its limit for each of its statements that create or drop a database (`STALL_MS` in `testing/pg.ts`). A long duration of one of these tests comes from the disk, and not from the coordinator.
- The helper waits for the first connection of the server, or of a new cluster, during `READY_MS` in `testing/pg.ts`: 20 seconds for the start of the server, and 60 seconds for one stall of the disk. A server that runs can accept its first connection late when the disk stalls. The helper runs its statements on that connection, and it opens no other connection before them. So a test or a hook that calls `createPrivateDatabase` also has `READY_MS` in its limit. A server that stays absent gives an error after the wait, so each test file that calls the helper waits 80 seconds. The error says to start the server, or to unset `TEST_DATABASE_URL`.
- `close` waits for the end of the sessions of its database before it drops the database, for `SESSIONS_END_MS` in `testing/pg.ts` at most: 5 seconds. `pg-pool` 3.14.0 resolves `pool.end()` when it removed its clients from its list, and their connections to the server are open at that moment. A drop that ends an open session can give its client the error `57P01`, and the pool emits that error. A test that has no listener for `error` on its pool then fails. So a test ends its pools and its connections, and then it calls `close` with no wait of its own. The sessions need less than 68 milliseconds under 24 busy processes on 8 cores (at most 67.79 milliseconds in 300 iterations on 2026-12-02). A session that stays longer gets the error `57P01` when the drop ends it.
- The test applies `schema/absurd-0.5.1.sql` to the new database. That file is a copy of `sql/absurd.sql` at tag `0.5.1` of the Absurd repository, which uses the Apache-2.0 license. Apply it once to each database. A second application fails, because the file has plain `create function` statements.
- Each session of the private database has `synchronous_commit` set to `off`. The throwaway cluster has the same setting. A commit then returns without a wait for the write-ahead log on the disk. The tests measure when a coordinator wakes, so a slow disk adds its latency to each commit. With the setting `on`, one deadline wake came 1.95 seconds late on a loaded machine, and the limit is 1 second. A crash of the server can lose the last commits of that database. The tests stop only the processes of the node, and each run starts with a new database.

When `LOOPER_RESOURCE_CLEANUP_FILE` is set, the test adds one block to that file before it creates each resource. Each block checks ownership and passes when its resource is gone. The block for a database on a server that stays up runs `bun testing/drop-database.ts`. It needs Bun and no PostgreSQL client tool, so it also works on a machine that has only Docker. When that server stopped, or when it ends the connection of the entry, the entry passes without output. When the server runs and the entry cannot drop the database, it prints the reason. `registerCleanup` in `testing/resources.ts` makes the directory of a new cleanup file. It refuses to make the directory of a file that it wrote to and that is gone, and it throws: a new directory would keep each block that follows, and no rule could remove it.

### A test that ends at its limit

A test can end at its limit, for example when the disk stalls longer than the limit of the test. Bun 1.4.4 then sends SIGTERM to each child process of the test file, so each cluster of the file stops, with the cluster of `beforeAll`. At the limit of a hook, Bun sends no signal to a child process (three probes on 2026-12-05: `beforeAll`, `beforeEach` and `afterEach`). The body of the test goes on while the next tests run, and its blocks `finally` did not run. On the base revision, 5 of the 27 tests of `testing/pg.test.ts` failed after one test ended at its limit, with no stall of the disk (2026-12-03). The file has three rules for that case. With these rules, only the test at its limit fails in that condition, and the 35 other tests pass.

- A hook `beforeEach` puts back the environment of the start of the file, and it restores each spy that a test left behind. `withEnvironment` puts nothing back when the hook ran after its call began: the call belongs to the test that ended.
- The same hook gives the file a cluster that answers. When the cluster of the file does not accept a connection and answer one statement in 2 seconds, the hook starts a new cluster with a new name. The hook `afterAll` closes each replaced cluster. With `TEST_DATABASE_URL`, the hook does not test the server, because only a child process of the file stops on that signal.
- Each client of `pg` in the helper has a listener for `error`: `clientWithErrorListener` in `testing/pg.ts`. When the server ends a connection, `pg` gives an error to the statement that runs, and the client emits the same error. Without a listener, Bun fails the test that runs at that moment.

### The repair after a limit in the other files of tests

Ten other files of tests start a cluster in `beforeAll`: `absurd-coordinator.test.ts`, `tests/budgets.test.ts`, `tests/persistence.test.ts`, `tests/worker.test.ts`, `tests/coordinator.test.ts`, `tests/writers.test.ts`, `tests/api.listen.test.ts`, `tests/api.http.test.ts`, `tests/api.stream.test.ts` and `tests/integration/production-install.test.ts`. They had no rule for a test that ends at its limit. On the base revision `a968ed2`, with one test at its limit at the start of the file and no `TEST_DATABASE_URL`, 1 to 129 tests of the file failed after that test, for example 107 of 107 in `tests/coordinator.test.ts` (2026-12-05; the table is in the note of T141). `repairAfterALimit` in `testing/repair.ts` has the rules for these files. With it, only the test at its limit fails in each of the ten files, at the start of the file and at its middle.

A file calls the function before its own hooks, at the top level of the file or in a block `describe`:

1. Write a function that sets the database of the file and builds again what the file derived from that database: its pool, its store and so on. The hook `beforeAll` of the file calls it with its first database. Give it to `rebuild`, give `current` and a base time `rebuildMs`, and keep the result.
2. Make each pool of `pg` of the file with `pool` of the result.
3. A test that needs another database gives that database to its own functions. It does not put that database in the variable of the file. A test at its limit runs no block `finally`, so the tests after it would get that database.

The function registers three hooks:

- The hook `beforeEach` puts back the environment of the start of the file, it restores each spy, and it gives the file a cluster that answers.
- The hook `afterEach` gives the file a cluster that answers. A hook `beforeAll` of a later block of the file runs before the hook `beforeEach` of the next test, so only this hook can give it a cluster that answers. The hook reports no error, because Bun runs no hook `afterEach` that comes after a hook that gave an error. The hook `beforeEach` tries again, and it reports the error.
- The hook `afterAll` closes each replaced cluster. It reports no error for the same reason.

A hook gives the file a cluster that answers in this way. When the database of the file owns its cluster and its server does not accept a connection and answer one statement in 2 seconds, the hook starts a new cluster. The name of the new database is `<prefix>_<old suffix>-again-<count of the replacements>`. Then the hook calls `rebuild`. With `TEST_DATABASE_URL`, the hook does not test the server, because only a child process of the file stops on that signal.

`pool` gives each pool a listener for `error`, and each client that a test checks out has it too. The listeners drop the error `57P01`, which ends a connection at the fast shutdown of the server and at `drop database`. Then `pg` gives the error `Connection terminated unexpectedly` for the end of that connection, and the listeners drop that error on the same client. For each other error, a statement tests the server of the pool. A server that stopped gives no answer, and the listeners drop the error, because it belongs to the limit of a test. A server that answers makes the listeners throw the error, so Bun fails the test that runs at that moment.

`testing/repair.test.ts` has 8 tests on the rules. `interruptedRepair` in `testing/repair-check.ts` runs `testing/repair-fixture.ts` in a second process of Bun, with one test at its limit. The checks need the PostgreSQL server binaries of the machine, and `bun test` skips them without the binaries. Six tests start a second process: a cluster of the fixture that ends at the limit of a test, a cluster that runs and gives no answer while connections of its pool end after the limit, a build that fails one time, an error of a connection while the server answers, a server that is not a child process of the file, and a file with no test at its limit. One test is on the name of the new database, and one test at the end of the file checks the temporary directories. Each check of a second process gets also that Bun reports no error that no test received, that no cluster and no process of that process stays, and that each block of the cleanup file of that process passes.

### A temporary directory of a test file

Bun 1.4.4 can exit before the body of a test ends: at the limit of a test, or with `bun test --bail`, which runs no hook `afterAll`. Then the code that removes a temporary directory of the test does not run. `testing/scratch.ts` makes each temporary directory of a test file with `createScratch(LABEL)`, and three rules remove the directory:

- `removeScratch` when the code of the test runs.
- The supervisor `testing/scratch-supervisor.ts` when Bun exited. `createScratch` starts one supervisor for each test file before the first directory, because each test file has its own module registry. The helper gives the supervisor the directory through a channel of IPC before the directory exists, and it makes the directory after the answer. The supervisor removes each directory at the end of that channel, and that end comes when Bun exited. The supervisor ignores SIGINT, SIGTERM and SIGHUP: Bun sends SIGTERM at the limit of a test, and the other tests of the file need their directories. One idle supervisor needs about 20 MB of memory.
- The cleanup file of Looper when each process died at once. `createScratch` adds one block to `LOOPER_RESOURCE_CLEANUP_FILE` before the directory exists.

The name of a directory is `<LOOPER_RESOURCE_PREFIX>_<label>-` and 12 hexadecimal characters. The supervisor removes a directory only when its name has the prefix of its operation.

`removeTree` in `testing/scratch.ts` removes a directory again until the directory is gone. In Bun 1.4.4, `rmSync` with `recursive` and `force` stops at the first entry that another process removed, and it gives no error. On 2026-12-04, one `rmSync` left the directory in 300 of 300 collisions with `rm -rf` on the machine of the development, and the loop left no directory.

`interruptedScratch` in `testing/scratch-check.ts` checks one test file. It runs `testing/scratch-fixture.ts` in a second process of Bun. It ends that process before the code of the test removes the directories: with `bun test --bail`, at the limit of a test, or with SIGKILL. The result has the directories and the processes of the run that are still there. Each test file that uses `createScratch` needs its own check, because the rules act in the process of that file. The test file `testing/scratch.test.ts` checks the rules. Each test file also has a hook `afterAll` at its end: `leftScratch()` in `testing/scratch.ts` gives the directories that the run made and did not remove, and the list must be empty.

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

`testing/pg.test.ts` has 36 tests. Eleven cover the private database, nine cover the tests that follow a test which ends at its limit, and 16 cover the throwaway cluster. The root command `bun run test` runs them also.

- `TEST_DATABASE_URL` names the server of the test. The test refuses a server on another host before it connects: in the URL, in the `host` parameter of the URL, and in `PGHOST`.
- The test creates its database on the local server and drops it at the end. On PostgreSQL 15 and later, the helper sends `create database` with the strategy `wal_log`.
- The test keeps a database of another operation. It replaces a database of the same name that belongs to this operation, which an interrupted run left.
- The registered cleanup block drops the database of an interrupted test. It runs with Bun as its only tool, so it needs no `psql`. The entry of the block passes without output when the server stopped. It reports a database that it cannot drop on a running server.
- The statement of the creation has the strategy `wal_log` from PostgreSQL 15 on, and no strategy before 15.
- The wait for the first connection is 20 seconds and the time of one stall of the disk (`READY_MS`).
- The helper waits for a server that accepts its first connection late. A proxy in front of the server gives its answer after 3 seconds, so the first attempt of the helper fails. The helper makes the database on the first connection that the server accepted, and it opens no second connection before that.
- A port without a server gives an error at the end of the wait. The error has the time of the wait, and it says to start the server or to unset `TEST_DATABASE_URL`.
- With the default wait, the error comes when `READY_MS` passed. The test makes the clock of `Date.now` run 80 times as fast, so the wait takes one second.
- `close` waits for the end of the sessions of its database. A proxy in front of the server keeps the end messages of the four clients of a pool after `pool.end()`, so their sessions stay open. The database stays during 0.5 seconds. When the proxy gives the end messages to the server, the sessions end, `close` drops the database, and the pool got no error.
- A session that stays delays the drop by `SESSIONS_END_MS` at most. The test makes the clock of `Date.now` run 8 times as fast, so the wait takes 0.625 seconds. The drop ends that session, and its client gets the error `57P01`.

Nine tests cover the tests that follow a test which ends at its limit (see the section "A test that ends at its limit").

- The first test leaves its environment, its clock and its blocks `finally` behind, as a test at its limit does. The test after it checks that the hook before it put the environment and the clock back. It checks also that the end of the body of the test before does not undo the environment of the test that runs.
- The hook keeps the server that answers. For a cluster of the file that stopped, it gives a new server with a new name.
- A client with a listener for `error` gives the error of a connection that ended to the statement that ran. Bun gets no error.
- A proxy in front of the server ends the connection of a client while a statement runs. The helper gives the error to its caller when it creates a database and when it applies the schema. `close` reports the error, and the database stays. The entry of the cleanup passes, and it prints nothing.
- `registerCleanup` makes the directory of a new cleanup file. It refuses a file that it wrote to and that is gone, and it makes no directory for it.

The throwaway cluster tests cover these cases.

- A new cluster starts under a `SPIKE_TMPDIR` with a path of 250 characters or more. The connection goes through `127.0.0.1`, and the cluster has no Unix socket. At the end, each process of the cluster ended, and its directory is gone.
- The helper waits for a cluster that accepts its first connection late. The postmaster starts 3 seconds after the helper started its program.
- When a statement fails after the cluster started, the helper stops the cluster with a fast shutdown, removes its directory and reports the error of the statement. The real `initdb` and the real postmaster of the machine run behind a script that writes each signal that it gets.
- When the helper cannot remove the directory of the cluster after that failure, the cluster stops and the error is still the error of the statement. The helper reports the directory that stays.
- When a test ends at its limit, each process of the cluster ends and its directory is gone while Bun still runs. A second process of Bun runs a test file with a test that never ends. Bun sends SIGTERM at the limit of that test, and the body of the test goes on. The cluster ends before Bun exits, so no block `finally` of that file ran.
- When Bun exits before the hook `afterAll` runs, each process of the cluster ends and its directory is gone. A second process of Bun runs a test file with `--bail` after a test that fails.
- When the postmaster ignores its fast shutdown, the supervisor ends each process of the cluster after `STOP_MS` and removes its directory. One process of the fake cluster is in a session of its own, as each child process of a postmaster of PostgreSQL is, and the path of the cluster has a symbolic link.
- When the postmaster stops on its fast shutdown and a process of its group stays, the supervisor ends that process and removes its directory. That stop does not wait for `STOP_MS`.
- The supervisor starts before `initdb`, and it ends when `initdb` fails.
- When the supervisor gets SIGTERM before the helper sends the start of the postmaster, the supervisor exits with the status 1 and removes nothing. The helper reports a cluster that does not start, and it removes the directory. The fake `initdb` sends the signal only when the supervisor catches SIGTERM, because a process of Bun gets its handlers after its first statements. The test fails when no handler came in `HANDLER_WAIT_MS`.
- When `initdb` fails, the helper removes its directory. The error has the reason.
- When the directory of the cluster has the marker of another operation and `initdb` fails, the helper keeps that directory.
- When the postmaster stops at its start, the helper removes its directory. The error has the last lines of the log of the postmaster.
- When the program of the postmaster is missing, the helper removes its directory. The error has the reason.
- When the postmaster is not ready in time, the helper stops each process of the cluster and removes its directory. The error has the last lines of the log of the postmaster.
- With the default wait, a cluster that never accepts a connection gives its error when that wait passed. The test makes the clock of `Date.now` run 80 times as fast, so the wait takes one second.

The first six tests of the throwaway cluster need the PostgreSQL server binaries of the machine, and `bun test` skips them without the binaries. The last ten tests use fake `initdb` and `postgres` programs, so they need no binaries. The test of the postmaster that ignores its fast shutdown waits `STOP_MS`. The test of a stop before the start of the postmaster waits `HANDLER_WAIT_MS` only when the supervisor catches no SIGTERM. The time limit of the wait for the first connection is `READY_MS` (see the section "Private database"). The option `readyTimeoutMs` of `createPrivateDatabase` changes that limit for a test, for the server and for the cluster.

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

The test prints these tables. The values are the ranges of 6 runs on a local PostgreSQL 16 cluster and of 12 runs on the compose database of the quickstart (PostgreSQL 17 in Docker). Each run started with a new database.

Replay history. The run has 25 results, so the coordinator waits 24 times after its start round. Both servers gave these rows.

| Style | Waits in one task | Coordinator tasks | Rows that the last wake loads | Rows loaded in total |
| --- | --- | ---: | ---: | ---: |
| `loop`: one task, each round and each wait in `ctx.step` | Not limited | 1 | 74 | 950 |
| `single`: one task, a plain wait after each round | Not limited | 1 | 25 | 325 |
| `bounded`: a new task after 4 waits | 4 | 7 | 4 | 61 |

Timing. The claim timeout is 2 seconds and the poll interval is 0.1 second.

| Measurement | Local cluster | Compose database |
| --- | --- | --- |
| Kill of the process to the first entry of the restarted process | 2.09 to 2.20 seconds | 2.10 to 2.22 seconds |
| Same, when the next coordinator task is pending after a continuation | 0.05 to 0.08 seconds | 0.07 to 0.10 seconds |
| Commit of a completion to the round that applies it, mean | 0.10 seconds | 0.10 seconds |
| Deadline to the terminal round | 0.07 seconds | 0.01 to 0.11 seconds |

With `synchronous_commit` on, a synchronous commit that meets a stall of the disk delays the terminal round. One run on a loaded machine had a terminal round 1.95 seconds after the deadline.

## What the spike does not cover

- Shared queues with runs of other coordinators.
- More than two processes for one run.
- A long run with many results, and the removal of old event rows.
- The cancellation of a coordinator task.
