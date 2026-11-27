import { parseJson } from "./schema";

export interface JevQuestion {
  type: "choice" | "noul" | "score";
  instructions?: string;
  criteria?: unknown;
  [field: string]: unknown;
}

export interface JevBody {
  model: string;
  state: unknown;
  questions: Record<string, JevQuestion>;
}

export interface JevAnswer {
  type?: string;
  choice?: string;
  noul?: number;
  score?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
}

export interface JevRecord {
  status?: number;
  error?: string;
  errorBody?: string;
  totalMs?: number;
  model?: string;
  requestId?: string;
  inputTokens?: number;
  outputTokens?: number;
  answers?: Record<string, JevAnswer>;
  summary?: string;
  problem?: string;
  valid?: boolean;
}

export interface TypesafeConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const levels = (criteria: unknown): string[] | null => {
  if (Array.isArray(criteria)) return criteria.map((_, i) => String(i));
  if (criteria && typeof criteria === "object") return Object.keys(criteria);
  return null;
};

export function checkAnswer(question: JevQuestion, answer: JevAnswer | undefined): string | null {
  if (!answer) return "answer is missing";
  const known = levels(question.criteria);
  switch (question.type) {
    case "choice":
      if (typeof answer.choice !== "string") return "choice is not a string";
      return known && !known.includes(answer.choice) ? `choice "${answer.choice}" is not a criterion` : null;
    case "noul":
      return typeof answer.noul === "number" && answer.noul >= 0 && answer.noul <= 1 ? null : "noul is not a probability";
    case "score":
      return typeof answer.score === "number" && known !== null && answer.score >= 0 && answer.score <= known.length - 1
        ? null
        : "score is outside the levels";
    default:
      return "unknown question type";
  }
}

export function summarizeAnswers(answers: Record<string, JevAnswer>): string {
  return Object.entries(answers)
    .map(([id, a]) => {
      if (typeof a.choice === "string") return `${id}=${a.choice}`;
      if (typeof a.noul === "number") return `${id}=${a.noul.toFixed(2)}`;
      if (typeof a.score === "number") return `${id}=${a.score.toFixed(2)}`;
      return `${id}=?`;
    })
    .join(" ");
}

export class TypesafeClient {
  constructor(private cfg: TypesafeConfig) {}

  private url(path: string): string {
    return `${this.cfg.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  private auth(): Record<string, string> {
    return { "content-type": "application/json", authorization: `Bearer ${this.cfg.apiKey}` };
  }

  private signal(): AbortSignal {
    return AbortSignal.timeout(this.cfg.timeoutMs ?? 20_000);
  }

  private fetch(): typeof fetch {
    return this.cfg.fetchImpl ?? fetch;
  }

  async listModels(): Promise<{ status: number; names: string[]; body: string }> {
    const res = await this.fetch()(this.url("/models"), { headers: this.auth(), signal: this.signal() });
    const body = await res.text();
    const parsed = parseJson(body).value as { models?: { name: string }[] } | undefined;
    return { status: res.status, names: (parsed?.models ?? []).map((m) => m.name), body: res.status === 200 ? "" : body.slice(0, 300) };
  }

  async systemone(body: JevBody): Promise<JevRecord> {
    const now = this.cfg.now ?? (() => performance.now());
    const start = now();
    const rec: JevRecord = {};
    try {
      const res = await this.fetch()(this.url("/systemone"), {
        method: "POST",
        headers: this.auth(),
        body: JSON.stringify(body),
        signal: this.signal(),
      });
      rec.status = res.status;
      rec.requestId = res.headers.get("x-typesafe-request-id") ?? undefined;
      const text = await res.text();
      rec.totalMs = now() - start;
      if (res.status !== 200) {
        rec.errorBody = text.slice(0, 400);
        rec.valid = false;
        return rec;
      }
      const parsed = parseJson(text);
      if (!parsed.ok) {
        rec.error = "response is not JSON";
        rec.errorBody = text.slice(0, 400);
        rec.valid = false;
        return rec;
      }
      const wire = parsed.value as { model?: string; answers?: Record<string, JevAnswer>; usage?: { input_tokens?: number; output_tokens?: number } };
      rec.model = wire.model;
      rec.answers = wire.answers ?? {};
      rec.inputTokens = wire.usage?.input_tokens;
      rec.outputTokens = wire.usage?.output_tokens;
      rec.summary = summarizeAnswers(rec.answers);
      const asked = Object.keys(body.questions);
      const problems = asked.flatMap((id) => {
        if (!(id in rec.answers!)) return [`${id}: answer is missing`];
        const problem = checkAnswer(body.questions[id], rec.answers![id]);
        return problem ? [`${id}: ${problem}`] : [];
      });
      const extra = Object.keys(rec.answers).filter((id) => !asked.includes(id));
      if (extra.length) problems.push(`unexpected answers: ${extra.join(", ")}`);
      rec.problem = problems.join("; ") || undefined;
      rec.valid = problems.length === 0 && typeof rec.model === "string";
    } catch (e) {
      rec.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      rec.totalMs = now() - start;
      rec.valid = false;
    }
    return rec;
  }
}
