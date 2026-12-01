import type { ProblemDetails, ResearchOperations } from './research-contract';

type ResponseOf<Operation extends keyof ResearchOperations> = ResearchOperations[Operation]['response'];
type ResearchFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ResearchClientConfig {
  baseUrl: string;
  apiKey?: string;
  fetch?: ResearchFetch;
}

export interface StreamCursor {
  afterSeq?: number | '';
  lastEventId?: number;
}

export class ResearchApiError extends Error {
  constructor(readonly status: number, readonly problem?: ProblemDetails) {
    super(problem?.detail ?? `Research API returned HTTP ${status}`);
    this.name = 'ResearchApiError';
  }
}

export class ResearchConnectionError extends Error {
  constructor(cause: unknown) {
    super('The connection to the research API failed', { cause });
    this.name = 'ResearchConnectionError';
  }
}

const RUNS_PATH = '/v1/research-runs';

function runPath(runId: string): string {
  return `${RUNS_PATH}/${encodeURIComponent(runId)}`;
}

function queryOf(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.set(name, String(value));
  }
  return query.size === 0 ? '' : `?${query}`;
}

export function createResearchClient(config: ResearchClientConfig) {
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  if (/[?#]/.test(baseUrl)) throw new Error('The research API base URL cannot have a query or fragment');
  const fetchRequest = config.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (config.apiKey !== undefined) headers.set('Authorization', `Bearer ${config.apiKey}`);
    let response: Response;
    try {
      response = await fetchRequest(`${baseUrl}${path}`, { ...init, headers, cache: 'no-store' });
    } catch (error) {
      init.signal?.throwIfAborted();
      throw new ResearchConnectionError(error);
    }
    if (!response.ok) {
      const problem: ProblemDetails | undefined = await response.json().catch(() => undefined);
      throw new ResearchApiError(response.status, problem);
    }
    return response;
  }

  async function json<Operation extends keyof ResearchOperations>(path: string, init: RequestInit): Promise<ResponseOf<Operation>> {
    const response = await request(path, init);
    try {
      return await response.json();
    } catch (error) {
      init.signal?.throwIfAborted();
      if (error instanceof SyntaxError) throw error;
      throw new ResearchConnectionError(error);
    }
  }

  return {
    getCapabilities: (signal?: AbortSignal) => json<'getCapabilities'>('/v1/capabilities', { signal }),

    createRun: (input: ResearchOperations['createRun']['request'], idempotencyKey: string, signal?: AbortSignal) =>
      json<'createRun'>(RUNS_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(input),
        signal,
      }),

    listRuns: (page: { cursor?: string; limit?: number } = {}, signal?: AbortSignal) =>
      json<'listRuns'>(`${RUNS_PATH}${queryOf({ cursor: page.cursor, limit: page.limit })}`, { signal }),

    getRun: (runId: string, signal?: AbortSignal) =>
      json<'getRun'>(runPath(runId), { signal }),

    async deleteRun(runId: string, signal?: AbortSignal): Promise<ResponseOf<'deleteRun'>> {
      await request(runPath(runId), { method: 'DELETE', signal });
    },

    listSources: (runId: string, signal?: AbortSignal) =>
      json<'listSources'>(`${runPath(runId)}/sources`, { signal }),

    listEvents: (runId: string, page: { afterSeq?: number; limit?: number } = {}, signal?: AbortSignal) =>
      json<'listEvents'>(`${runPath(runId)}/events${queryOf({ after: page.afterSeq, limit: page.limit })}`, { signal }),

    openRunStream: (runId: string, cursor: StreamCursor = {}, signal?: AbortSignal): Promise<Response> => {
      const headers = new Headers({ Accept: 'text/event-stream' });
      if (cursor.lastEventId !== undefined) headers.set('Last-Event-ID', String(cursor.lastEventId));
      return request(`${runPath(runId)}/stream${queryOf({ after: cursor.afterSeq })}`, { headers, signal });
    },

    getReport: (runId: string, signal?: AbortSignal) =>
      json<'getReport'>(`${runPath(runId)}/report`, { signal }),

    finalizeRun: (runId: string, signal?: AbortSignal) =>
      json<'finalizeRun'>(`${runPath(runId)}/actions/finalize`, { method: 'POST', signal }),

    cancelRun: (runId: string, signal?: AbortSignal) =>
      json<'cancelRun'>(`${runPath(runId)}/actions/cancel`, { method: 'POST', signal }),
  };
}

export type ResearchClient = ReturnType<typeof createResearchClient>;
