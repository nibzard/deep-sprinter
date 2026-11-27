import { createHash } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Usage } from "./limits";
import type { CapabilitiesResult, ChatGroup, JevGroup, PhaseName, Plan, ProbeResult, QuotaResult, QuotaWait } from "./phases";
import type { Distribution } from "./stats";

export interface RunRecord {
  at: string;
  phases: PhaseName[];
  /** The plan of this run, so that a report stays correct when phases run again with other counts. */
  plan: Plan;
  usage: Usage;
  /** The delay of the event loop of the client and the load of the machine during the phases. */
  client?: {
    loopDelayMs: Distribution;
    loadAverageStart: number[];
    loadAverageEnd: number[];
    cpus: number;
  };
}

/** Headers of the first chat response of the first run: account limits and one response identifier. */
export interface FirstResponse {
  at: string;
  headers: Record<string, string>;
}

/** The result of a phase that a later run replaced. The spend stays in `runs`. */
export interface Superseded {
  phase: PhaseName;
  at: string;
  summary: string;
  results?: ProbeResult[];
}

export interface RunData {
  schemaVersion: 1;
  createdAt: string;
  updatedAt: string;
  environment: {
    bunVersion: string;
    platform: string;
    arch: string;
    cerebrasBaseUrl: string;
    typesafeBaseUrl: string;
    network: { measuredAt: string; roundTripMs: number[] } | null;
  };
  models: {
    cerebras: { listedAt: string; status: number; ids: string[] };
    typesafe: { listedAt: string; status: number; names: string[] };
  };
  plan: Plan;
  budgetUsd: number;
  admission: boolean;
  firstResponse: FirstResponse | null;
  capabilities: CapabilitiesResult | null;
  /** How many tokens the account of the provider reserves for a request, and when it releases them. */
  quota: QuotaResult | null;
  throughput: { at: string; groups: ChatGroup[] } | null;
  modes: { at: string; groups: ChatGroup[] } | null;
  roles: { at: string; groups: ChatGroup[] } | null;
  overload: { at: string; groups: ChatGroup[]; recovery: QuotaWait } | null;
  jev: { at: string; groups: JevGroup[] } | null;
  superseded: Superseded[];
  /** One entry for each `run` invocation, so that every request that spent money is counted. */
  runs: RunRecord[];
  /** Set when the entries in `runs` were repaired by hand, with the reason. */
  ledgerNote?: string;
}

/** The path of the lock file of a data file. The lock file is in the temporary directory, so that it stays out of the repository. */
export function lockPath(file: string): string {
  return `${tmpdir()}/provider-throughput-${createHash("sha256").update(file).digest("hex").slice(0, 16)}.lock`;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Stops two runs that write the same data file at the same time. Each run keeps the whole data file in memory and writes all of it, so a save of one run removes the record of the other run. The lock file holds the process id of its owner. A run removes the lock of a process that no longer runs.
 */
export function lockData(file: string): () => void {
  const path = lockPath(file);
  const own = String(process.pid);
  const partial = `${path}.${process.pid}`;
  for (;;) {
    writeFileSync(partial, own);
    try {
      linkSync(partial, path);
    } catch (e) {
      unlinkSync(partial);
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let owner = 0;
      try {
        owner = Number(readFileSync(path, "utf8"));
      } catch {
        // The owner removes its lock file at this moment.
      }
      if (owner > 0 && running(owner)) {
        throw new Error(`another run (process ${owner}) writes this data file. Wait for the end of that run, or give this run its own data file with --data.`);
      }
      try {
        unlinkSync(path);
      } catch {
        // The lock file is already gone.
      }
      continue;
    }
    unlinkSync(partial);
    return () => {
      try {
        if (readFileSync(path, "utf8") === own) unlinkSync(path);
      } catch {
        // The lock file is already gone.
      }
    };
  }
}

/** The result of one phase. `null` means that the phase did not run yet. */
export type PhaseResult = NonNullable<RunData[PhaseName]>;
