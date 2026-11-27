import { parseJson, validateSchema } from "./schema";
import { readSse } from "./sse";

export interface Message {
  role: string;
  content: string;
}

export interface ChatBody {
  model: string;
  messages: Message[];
  [field: string]: unknown;
}

export interface ChatRecord {
  status?: number;
  error?: string;
  errorBody?: string;
  tHeadersMs?: number;
  tFirstByteMs?: number;
  /** Time to the first token of any kind: reasoning or answer. */
  ttftMs?: number;
  /** Time to the first answer token. */
  ttfaMs?: number;
  tLastTokenMs?: number;
  totalMs?: number;
  chunks?: number;
  /** The stream ended with `data: [DONE]`. */
  done?: boolean;
  finish?: string;
  model?: string;
  fingerprint?: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  queueMs?: number;
  prefillMs?: number;
  decodeMs?: number;
  serverTotalMs?: number;
  providerDecodeTokPerSec?: number;
  clientDecodeTokPerSec?: number;
  contentChars?: number;
  reasoningChars?: number;
  jsonOk?: boolean;
  schemaOk?: boolean;
  schemaError?: string;
  truncated?: boolean;
  valid?: boolean;
  remainingTokensMinute?: number;
  remainingRequestsMinute?: number;
  retryAfterSec?: number;
  rateLimit?: Record<string, string>;
  /** Answer text. Callers that persist records keep a prefix only when it is needed. */
  content?: string;
}

export interface ClientConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const HEADER_PATTERN = /^(x-ratelimit-|retry-after$|inference-id$|x-request-id$)/;

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface Wire {
  model?: string;
  system_fingerprint?: string;
  choices?: {
    finish_reason?: string | null;
    message?: { content?: string | null; reasoning?: string | null };
    delta?: { content?: string | null; reasoning?: string | null };
  }[];
  usage?: WireUsage | null;
  time_info?: { queue_time?: number; prompt_time?: number; completion_time?: number; total_time?: number } | null;
}

const sec = (v: number | undefined): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v * 1000 : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const headerNumber = (res: Response, name: string): number | undefined => {
  const value = res.headers.get(name);
  return value === null ? undefined : num(Number(value));
};

export class CerebrasClient {
  constructor(private cfg: ClientConfig) {}

  private url(path: string): string {
    return `${this.cfg.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  private auth(): Record<string, string> {
    return { "content-type": "application/json", authorization: `Bearer ${this.cfg.apiKey}` };
  }

  private signal(): AbortSignal {
    return AbortSignal.timeout(this.cfg.timeoutMs ?? 60_000);
  }

  private fetch(): typeof fetch {
    return this.cfg.fetchImpl ?? fetch;
  }

  private now(): () => number {
    return this.cfg.now ?? (() => performance.now());
  }

  async listModels(): Promise<{ status: number; ids: string[]; body: string }> {
    const res = await this.fetch()(this.url("/models"), { headers: this.auth(), signal: this.signal() });
    const body = await res.text();
    const parsed = parseJson(body).value as { data?: { id: string }[] } | undefined;
    return { status: res.status, ids: (parsed?.data ?? []).map((m) => m.id), body: res.status === 200 ? "" : body.slice(0, 300) };
  }

  async ping(): Promise<{ status: number; totalMs: number }> {
    const now = this.now();
    const start = now();
    const res = await this.fetch()(this.url("/models"), { headers: this.auth(), signal: this.signal() });
    await res.text();
    return { status: res.status, totalMs: now() - start };
  }

  async chat(body: ChatBody, schema?: unknown, onHeaders?: (rec: ChatRecord) => void): Promise<ChatRecord> {
    const now = this.now();
    const start = now();
    const rec: ChatRecord = {};
    const text = { content: "", reasoningChars: 0 };
    const streaming = body.stream === true;

    const fill = (u: WireUsage) => {
      rec.promptTokens = num(u.prompt_tokens);
      rec.completionTokens = num(u.completion_tokens);
      rec.reasoningTokens = num(u.completion_tokens_details?.reasoning_tokens);
      rec.cachedTokens = num(u.prompt_tokens_details?.cached_tokens);
    };

    const apply = (j: Wire, atMs: number) => {
      rec.model = j.model ?? rec.model;
      rec.fingerprint = j.system_fingerprint ?? rec.fingerprint;
      const choice = j.choices?.[0];
      const piece = streaming ? choice?.delta : choice?.message;
      const answer = piece?.content ?? "";
      const reasoning = piece?.reasoning ?? "";
      if (reasoning) {
        text.reasoningChars += reasoning.length;
        rec.ttftMs ??= atMs;
      }
      if (answer) {
        text.content += answer;
        rec.ttftMs ??= atMs;
        rec.ttfaMs ??= atMs;
      }
      if (reasoning || answer) rec.tLastTokenMs = atMs;
      if (choice?.finish_reason) {
        rec.finish = choice.finish_reason;
        if (j.usage) fill(j.usage);
        if (j.time_info) {
          rec.queueMs = sec(j.time_info.queue_time);
          rec.prefillMs = sec(j.time_info.prompt_time);
          rec.decodeMs = sec(j.time_info.completion_time);
          rec.serverTotalMs = sec(j.time_info.total_time);
        }
      }
    };

    try {
      const res = await this.fetch()(this.url("/chat/completions"), {
        method: "POST",
        headers: this.auth(),
        body: JSON.stringify(body),
        signal: this.signal(),
      });
      rec.status = res.status;
      rec.tHeadersMs = now() - start;
      const selected: Record<string, string> = {};
      for (const [name, value] of res.headers) if (HEADER_PATTERN.test(name)) selected[name] = value;
      rec.rateLimit = selected;
      rec.remainingTokensMinute = headerNumber(res, "x-ratelimit-remaining-tokens-minute");
      rec.remainingRequestsMinute = headerNumber(res, "x-ratelimit-remaining-requests-minute");
      rec.retryAfterSec = headerNumber(res, "retry-after");
      onHeaders?.(rec);

      if (res.status !== 200) {
        rec.errorBody = (await res.text()).slice(0, 600);
      } else if (streaming) {
        if (!res.body) throw new Error("the response has no body");
        rec.done = false;
        await readSse(res.body, {
          now: () => now() - start,
          onChunk: (atMs) => {
            rec.tFirstByteMs ??= atMs;
          },
          onEvent: (ev) => {
            if (ev.data === "[DONE]") {
              rec.done = true;
              return;
            }
            const parsed = parseJson(ev.data);
            if (!parsed.ok) {
              rec.error = "a stream event is not JSON";
              return;
            }
            rec.chunks = (rec.chunks ?? 0) + 1;
            apply(parsed.value as Wire, ev.atMs);
          },
        });
      } else {
        const raw = await res.text();
        const parsed = parseJson(raw);
        if (!parsed.ok) rec.errorBody = raw.slice(0, 600);
        else {
          rec.chunks = 1;
          apply(parsed.value as Wire, now() - start);
        }
      }
    } catch (e) {
      rec.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }

    rec.totalMs = now() - start;
    rec.content = text.content;
    rec.contentChars = text.content.length;
    rec.reasoningChars = text.reasoningChars;
    rec.truncated = rec.finish === "length";
    if (rec.status === 200 && rec.chunks) {
      const parsed = parseJson(text.content);
      rec.jsonOk = parsed.ok;
      if (parsed.ok && schema !== undefined) {
        rec.schemaError = validateSchema(schema, parsed.value) ?? undefined;
        rec.schemaOk = rec.schemaError === undefined;
      }
    }
    rec.valid =
      rec.status === 200 &&
      rec.finish !== undefined &&
      rec.jsonOk === true &&
      (schema === undefined || rec.schemaOk === true) &&
      !rec.truncated;
    if (rec.decodeMs && rec.decodeMs > 0 && rec.completionTokens) {
      rec.providerDecodeTokPerSec = rec.completionTokens / (rec.decodeMs / 1000);
    }
    if (rec.ttftMs !== undefined && rec.tLastTokenMs !== undefined && rec.tLastTokenMs > rec.ttftMs && rec.completionTokens) {
      rec.clientDecodeTokPerSec = rec.completionTokens / ((rec.tLastTokenMs - rec.ttftMs) / 1000);
    }
    return rec;
  }
}

export function usageOf(rec: ChatRecord) {
  if (rec.status !== 200 || rec.promptTokens === undefined || rec.completionTokens === undefined) return null;
  return {
    promptTokens: rec.promptTokens,
    cachedTokens: rec.cachedTokens ?? 0,
    completionTokens: rec.completionTokens,
    reasoningTokens: rec.reasoningTokens ?? 0,
  };
}

/** Drops fields that repeat in every record and long text, so the stored raw data stays small. */
export function compact(rec: ChatRecord, keepContent = false): ChatRecord {
  const { content, rateLimit, ...rest } = rec;
  const out: ChatRecord = { ...rest };
  if (keepContent && content !== undefined) out.content = content.slice(0, 400);
  if (out.schemaError) out.schemaError = out.schemaError.slice(0, 160);
  if (out.errorBody) out.errorBody = out.errorBody.slice(0, 400);
  return out;
}
