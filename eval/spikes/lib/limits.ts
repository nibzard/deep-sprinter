export interface QwenUsage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export interface JevUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface Usage {
  qwen: QwenUsage;
  qwenRequests: number;
  jev: JevUsage;
  jevRequests: number;
}

export const PRICE_USD_PER_MTOK = {
  "qwen-3.8-27b": { input: 0.99, output: 1.49 },
  jev: { input: 0.042, output: 0 },
} as const;

const MTOK = 1_000_000;

export function emptyUsage(): Usage {
  return {
    qwen: { promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0 },
    qwenRequests: 0,
    jev: { inputTokens: 0, outputTokens: 0 },
    jevRequests: 0,
  };
}

/** Adds the delta to the target and returns the target. */
export function addUsage(target: Usage, delta: Partial<Usage>): Usage {
  if (delta.qwen) {
    target.qwen.promptTokens += delta.qwen.promptTokens;
    target.qwen.cachedTokens += delta.qwen.cachedTokens;
    target.qwen.completionTokens += delta.qwen.completionTokens;
    target.qwen.reasoningTokens += delta.qwen.reasoningTokens;
  }
  target.qwenRequests += delta.qwenRequests ?? 0;
  if (delta.jev) {
    target.jev.inputTokens += delta.jev.inputTokens;
    target.jev.outputTokens += delta.jev.outputTokens;
  }
  target.jevRequests += delta.jevRequests ?? 0;
  return target;
}

export function mergeUsage(list: Usage[]): Usage {
  return list.reduce((acc, u) => addUsage(acc, u), emptyUsage());
}

export function costUsd(u: Usage): { cerebras: number; typesafe: number; total: number } {
  const q = PRICE_USD_PER_MTOK["qwen-3.8-27b"];
  const j = PRICE_USD_PER_MTOK.jev;
  const cerebras = (u.qwen.promptTokens * q.input + u.qwen.completionTokens * q.output) / MTOK;
  const typesafe = (u.jev.inputTokens * j.input + u.jev.outputTokens * j.output) / MTOK;
  return { cerebras, typesafe, total: cerebras + typesafe };
}

export class BudgetGuard {
  private reserved = 0;

  constructor(
    readonly limitUsd: number,
    private spent: () => number,
  ) {}

  reserve(usd: number): void {
    if (this.spent() + this.reserved + usd > this.limitUsd) {
      throw new Error(
        `Budget guard stopped dispatch: spent $${this.spent().toFixed(4)}, reserved $${this.reserved.toFixed(4)}, limit $${this.limitUsd}`,
      );
    }
    this.reserved += usd;
  }

  release(usd: number): void {
    this.reserved -= usd;
  }
}

/** The largest completion part of a reservation. The account takes this number of completion tokens when the request omits the completion limit or sends -1 (quota phase of 2026-11-27). */
export const MAX_COMPLETION_RESERVATION = 16_384;

interface ReservationBody {
  messages: { content: string }[];
  max_completion_tokens?: number;
}

/** The prompt estimate and the completion part of the reservation that the account takes at admission. The prompt estimate is above the token count. */
export function reservationParts(body: ReservationBody): { prompt: number; completion: number } {
  const prompt = Math.ceil(body.messages.reduce((n, m) => n + m.content.length, 0) / 3);
  const stated = Number(body.max_completion_tokens ?? MAX_COMPLETION_RESERVATION);
  return { prompt, completion: stated <= 0 ? MAX_COMPLETION_RESERVATION : Math.min(stated, MAX_COMPLETION_RESERVATION) };
}

export function estimateReservation(body: ReservationBody): number {
  const { prompt, completion } = reservationParts(body);
  return prompt + completion;
}

export function worstCaseUsd(model: keyof typeof PRICE_USD_PER_MTOK, promptTokens: number, completionTokens: number): number {
  const price = PRICE_USD_PER_MTOK[model];
  return (promptTokens * price.input + completionTokens * price.output) / MTOK;
}

export class TokenBucket {
  private tokens: number;
  private updatedAt: number;
  private inFlight = 0;

  constructor(
    readonly capacity: number,
    private now: () => number = () => performance.now(),
  ) {
    this.tokens = capacity;
    this.updatedAt = now();
  }

  get outstanding(): number {
    return this.inFlight;
  }

  get available(): number {
    return this.tokens;
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.updatedAt) / 60_000) * this.capacity);
    this.updatedAt = t;
  }

  delayFor(tokens: number): number {
    this.refill();
    return this.tokens >= tokens ? 0 : ((tokens - this.tokens) / this.capacity) * 60_000;
  }

  take(tokens: number): void {
    this.refill();
    this.tokens -= tokens;
    this.inFlight++;
  }

  settle(reserved: number, actual: number): void {
    this.refill();
    this.tokens = Math.min(this.capacity, this.tokens + reserved - actual);
    this.inFlight--;
  }

  /** Lowers the mirror to a remaining value that the provider reports at admission time. */
  observe(remaining: number): void {
    if (Number.isFinite(remaining) && remaining < this.tokens) this.tokens = remaining;
  }

  /** Adopts a remaining value that the provider reports while no request is in flight. */
  reset(remaining: number): void {
    if (this.inFlight === 0 && Number.isFinite(remaining)) {
      this.tokens = Math.min(this.capacity, remaining);
      this.updatedAt = this.now();
    }
  }
}
