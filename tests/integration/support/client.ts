/** A client of the `/v1` API over HTTP. Each response goes through the published contract before the test reads it. */
import type { Contract } from './contract';

/** How a request carries the API key. A client sends it in the header only (spec.md §8.3). */
export type Authentication = 'header' | 'none' | 'query string';

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  /** The body of the response as JSON, or `undefined` when the response has no body. */
  readonly body: any;
}

export interface CallOptions {
  readonly body?: unknown;
  readonly auth?: Authentication;
  readonly key?: string;
  readonly headers?: Record<string, string>;
}

let keys = 0;

/** A key of the idempotency of one create request. The contract asks for 8 characters at least. */
export function newIdempotencyKey(): string {
  return `integration-${process.pid}-${++keys}`;
}

export class Client {
  constructor(
    readonly origin: string,
    readonly contract: Contract,
    /** The API key of the deployment. */
    readonly key: string,
  ) {}

  /** Sends one request. The path has no query string: `query` has the parameters. */
  async call(method: string, path: string, options: CallOptions = {}, query: Record<string, string | number> = {}): Promise<Answer> {
    const auth = options.auth ?? 'header';
    const parameters = new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]));
    if (auth === 'query string') parameters.set('api_key', options.key ?? this.key);
    const target = `${path}${parameters.size === 0 ? '' : `?${parameters}`}`;
    const headers: Record<string, string> = {
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(auth === 'header' ? { Authorization: `Bearer ${options.key ?? this.key}` } : {}),
      ...options.headers,
    };
    const response = await fetch(`${this.origin}${target}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    this.contract.response(method, path, response.status, response.headers, text);
    return { status: response.status, headers: response.headers, text, body: text === '' ? undefined : JSON.parse(text) };
  }

  /** Creates a run with a new key of idempotency, or with the key that the caller gives. */
  create(body: Record<string, unknown>, options: Omit<CallOptions, 'body' | 'headers'> & { idempotencyKey?: string } = {}): Promise<Answer> {
    return this.call('POST', '/v1/research-runs', { ...options, body, headers: { 'Idempotency-Key': options.idempotencyKey ?? newIdempotencyKey() } });
  }

  /** Each event of a run, read in pages that the cursor `after` joins. */
  async events(runId: string, pageSize = 2): Promise<{ events: Record<string, any>[]; pages: Answer[] }> {
    const events: Record<string, any>[] = [];
    const pages: Answer[] = [];
    for (let after = 0; ; ) {
      const page = await this.call('GET', `/v1/research-runs/${runId}/events`, {}, { after, limit: pageSize });
      pages.push(page);
      events.push(...page.body.data);
      if (page.body.data.length < pageSize) return { events, pages };
      after = page.body.data.at(-1).id;
    }
  }

  /** Reads the run until `ready` accepts its status, or until the time ends. */
  async awaitStatus(runId: string, statuses: readonly string[], timeoutMs: number): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const run = (await this.call('GET', `/v1/research-runs/${runId}`)).body;
      if (statuses.includes(run.status)) return run;
      if (Date.now() > deadline) throw new Error(`The run ${runId} did not reach ${statuses.join(' or ')} in ${timeoutMs} ms. Its status is ${run.status}.`);
      await Bun.sleep(20);
    }
  }
}
