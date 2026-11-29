import type pg from "pg";
import { HOLD_MAX_WAIT_MS } from "./settings";

/** `POINT@N` stops a coordinator at the Nth pass of `POINT` in one process. */
export interface HoldSpec {
  point: string;
  nth: number;
}

export function parseHold(text: string | undefined): HoldSpec | null {
  if (!text) return null;
  const match = /^([a-z.-]+)@([1-9][0-9]*)$/.exec(text);
  if (!match) throw new Error(`the hold must look like POINT@N, got "${text}"`);
  return { point: match[1], nth: Number(match[2]) };
}

export type HoldResult = "passed" | "released" | "expired";

export interface HoldControl {
  /** Stops when this pass is the Nth pass of `point` in this process, until the test opens the gate. */
  maybeHold(point: string, options?: { active?: boolean }): Promise<HoldResult>;
}

export function gateId(runId: string, spec: HoldSpec): string {
  return `${runId}:${spec.point}@${spec.nth}`;
}

/**
 * Creates the stop control of one coordinator.
 *
 * The control writes with autocommit connections, so the test sees a stop also when the
 * coordinator stops inside an open transaction.
 */
export function createHoldControl(pool: pg.Pool, runId: string, spec: HoldSpec | null): HoldControl {
  return {
    async maybeHold(point, options = {}) {
      if (!spec || spec.point !== point || options.active === false) return "passed";
      const hit = await pool.query<{ hits: number }>(
        `insert into spike_hold_hits (run_id, point, pid, hits) values ($1, $2, $3, 1)
         on conflict (run_id, point, pid) do update set hits = spike_hold_hits.hits + 1
         returning hits`,
        [runId, point, process.pid],
      );
      if (hit.rows[0].hits !== spec.nth) return "passed";
      const gate = gateId(runId, spec);
      await pool.query(
        `insert into spike_crash_marks (mark_id, run_id, point, nth, pid) values ($1, $2, $3, $4, $5)
         on conflict do nothing`,
        [gate, runId, point, spec.nth, process.pid],
      );
      return await waitForGate(pool, gate);
    },
  };
}

export async function waitForGate(pool: pg.Pool, gate: string): Promise<HoldResult> {
  const deadline = Date.now() + HOLD_MAX_WAIT_MS;
  for (;;) {
    const state = await pool.query<{ released: boolean }>(`select released from spike_gates where gate_id = $1`, [
      gate,
    ]);
    if (state.rows[0]?.released) return "released";
    if (Date.now() >= deadline) return "expired";
    await Bun.sleep(10);
  }
}
