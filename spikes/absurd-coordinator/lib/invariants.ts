import type pg from "pg";

/**
 * Checks the invariants of one run and returns each violation as one sentence.
 *
 * An empty list means that the run holds. The checks also hold while the run is active.
 */
export async function invariantViolations(pool: pg.Pool, runId: string): Promise<string[]> {
  const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = [runId]): Promise<T[]> =>
    (await pool.query<T>(sql, params)).rows;
  const violations: string[] = [];
  const run = (await rows<RunState>(`select * from spike_runs where run_id = $1`))[0];
  if (!run) return [`run ${runId} does not exist`];

  // 1. Only a completion that signaled while the run was active is applied.
  for (const row of await rows<{ seq: string }>(
    `select a.result_seq::text as seq
       from spike_applied a
      where a.run_id = $1
        and not exists (
          select 1 from spike_results r
           where r.run_id = a.run_id and r.seq = a.result_seq and r.signalled_gen is not null)`,
  )) {
    violations.push(`result ${row.seq} is applied without a signal`);
  }

  // 2. Each applied result has exactly one effect.
  for (const row of await rows<{ result_seq: string | null; effects: string }>(
    `select e.result_seq::text, count(*)::text as effects
       from spike_effects e
      where e.run_id = $1 and e.kind = 'apply'
      group by e.result_seq
     having count(*) <> 1 or e.result_seq is null`,
  )) {
    violations.push(`result ${row.result_seq} has ${row.effects} apply effects`);
  }
  const applied = await rows<{ applied: number; effects: number }>(
    `select (select count(*)::int from spike_applied where run_id = $1) as applied,
            (select count(*)::int from spike_effects where run_id = $1 and kind = 'apply') as effects`,
  );
  if (applied[0].applied !== applied[0].effects) violations.push("the apply effects and the applied rows differ");
  if (run.applied_count !== applied[0].applied) violations.push(`applied_count is ${run.applied_count} and ${applied[0].applied} rows are applied`);

  // 3. No completion is lost: the first round after the publish of a generation applies all results
  //    that signaled that generation.
  for (const row of await rows<{ seq: string; gen: number }>(
    `select r.seq::text as seq, r.signalled_gen as gen
       from spike_results r
       join spike_rounds nx on nx.run_id = r.run_id and nx.gen_before = r.signalled_gen
      where r.run_id = $1 and r.signalled_gen is not null and r.seq > nx.cursor_after`,
  )) {
    violations.push(`result ${row.seq} signaled generation ${row.gen} after the round of that generation read the results`);
  }

  // 4. The cursor passes no result that still needs an apply.
  for (const row of await rows<{ seq: string }>(
    `select r.seq::text as seq
       from spike_results r
      where r.run_id = $1 and r.seq <= (select cursor from spike_runs where run_id = $1)
        and r.signalled_gen is not null
        and not exists (select 1 from spike_applied a where a.run_id = r.run_id and a.result_seq = r.seq)`,
  )) {
    violations.push(`the cursor passed result ${row.seq} without an apply`);
  }
  const frontier = await rows<{ cursor: string; max_applied: string | null }>(
    `select cursor::text, (select max(result_seq)::text from spike_applied where run_id = $1) as max_applied
       from spike_runs where run_id = $1`,
  );
  if (Number(frontier[0].cursor) !== Number(frontier[0].max_applied ?? 0)) {
    violations.push(`the cursor is ${frontier[0].cursor} and the last applied result is ${frontier[0].max_applied ?? "none"}`);
  }

  // 5. The generations form one chain, and a terminal round publishes none.
  const rounds = await rows<Round>(
    `select round, gen_before, gen_after, outcome from spike_rounds where run_id = $1 order by round`,
  );
  rounds.forEach((round, index) => {
    const expectedBefore = index === 0 ? 0 : rounds[index - 1].gen_after;
    if (round.gen_before !== expectedBefore) violations.push(`round ${round.round} starts at generation ${round.gen_before}, after ${expectedBefore}`);
    if (round.outcome === "completed" || round.outcome === "deadline") {
      if (round.gen_after !== round.gen_before) violations.push(`round ${round.round} is terminal and publishes a generation`);
    } else if (round.gen_after !== round.gen_before + 1) {
      violations.push(`round ${round.round} publishes generation ${round.gen_after} after ${round.gen_before}`);
    }
  });

  // 6. The run is terminal exactly once.
  const terminal = await rows<{ effects: number; rounds: number }>(
    `select (select count(*)::int from spike_effects where run_id = $1 and kind = 'terminal') as effects,
            (select count(*)::int from spike_rounds where run_id = $1 and outcome in ('completed', 'deadline')) as rounds`,
  );
  const expectedTerminal = run.status === "active" ? 0 : 1;
  if (terminal[0].effects !== expectedTerminal) violations.push(`the run has ${terminal[0].effects} terminal effects`);
  if (terminal[0].rounds !== expectedTerminal) violations.push(`the run has ${terminal[0].rounds} terminal rounds`);
  const afterTerminal = await rows<{ n: number }>(
    `select count(*)::int as n from spike_rounds
      where run_id = $1 and outcome in ('continue', 'handover')
        and round > (select max(round) from spike_rounds where run_id = $1 and outcome in ('completed', 'deadline'))`,
  );
  if (afterTerminal[0].n > 0) violations.push("a round continued after the terminal round");
  if (run.status !== "active") {
    for (const row of await rows<{ seq: string }>(
      `select r.seq::text as seq
         from spike_results r
        where r.run_id = $1 and r.signalled_gen is not null
          and not exists (select 1 from spike_applied a where a.run_id = r.run_id and a.result_seq = r.seq)`,
    )) {
      violations.push(`result ${row.seq} signaled and is not applied at the end of the run`);
    }
  }
  if (run.status === "completed" && (run.applied_count !== run.expected || applied[0].applied !== run.expected)) {
    violations.push(`the run completed with ${applied[0].applied} of ${run.expected} results applied`);
  }

  // 7. A continuation bounds the waits of each coordinator task: each segment has at most
  //    `handover_every` rounds that wait, and then one round that starts the next segment.
  if (run.handover_every > 0) {
    for (const row of await rows<{ segment: number; wakes: number }>(
      `select segment, count(*)::int as wakes from spike_rounds
        where run_id = $1 and outcome = 'continue' group by segment
       having count(*) > $2`,
      [runId, run.handover_every],
    )) {
      violations.push(`segment ${row.segment} waited ${row.wakes} times`);
    }
  }
  return violations;
}

interface RunState {
  status: string;
  cursor: string;
  applied_count: number;
  expected: number;
  handover_every: number;
}

interface Round {
  round: number;
  gen_before: number;
  gen_after: number;
  outcome: string;
}
