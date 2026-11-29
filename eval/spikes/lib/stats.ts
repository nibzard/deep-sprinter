export interface Distribution {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

const empty: Distribution = { n: 0, min: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN, mean: NaN };

export function percentile(values: ReadonlyArray<number | undefined | null>, p: number): number {
  const s = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const at = (p / 100) * (s.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return s[lo] + (s[hi] - s[lo]) * (at - lo);
}

export function distribution(values: ReadonlyArray<number | undefined | null>): Distribution {
  const s = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (s.length === 0) return empty;
  return {
    n: s.length,
    min: s.reduce((a, b) => Math.min(a, b), Infinity),
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s.reduce((a, b) => Math.max(a, b), -Infinity),
    mean: s.reduce((a, b) => a + b, 0) / s.length,
  };
}

export function counts(values: unknown[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) {
    const key = v === undefined || v === null || v === "" ? "none" : String(v);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

export function sum(values: ReadonlyArray<number | undefined | null>): number {
  return values.reduce<number>((a, v) => a + (typeof v === "number" && Number.isFinite(v) ? v : 0), 0);
}

/** Measures how late the event loop of the client runs its timers. A late timer adds the same delay to each client time in the report. */
export function startLoopMonitor(intervalMs = 10): { delays: number[]; stop: () => void } {
  const delays: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    delays.push(Math.max(0, now - last - intervalMs));
    last = now;
  }, intervalMs);
  return { delays, stop: () => clearInterval(timer) };
}

export function fixed(v: number, digits: number): string {
  return Number.isFinite(v) ? v.toFixed(digits) : "n/a";
}

export function csv(head: string[], rows: unknown[][]): string {
  const cell = (v: unknown): string => {
    if (v === undefined || v === null) return "";
    const s = typeof v === "number" ? (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : "") : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [head.join(","), ...rows.map((r) => r.map(cell).join(","))].join("\n");
}

export function mdTable(head: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(head), `| ${head.map(() => "---").join(" | ")} |`, ...rows.map(line)].join("\n");
}

export function code(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
