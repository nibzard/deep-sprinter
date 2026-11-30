import type { RunCapabilities } from '../research/runs/index';
import type { ResearchService } from '../service/index';
import { API_KEY_VARIABLE, type ApiAuth } from './auth';
import { problemResponse } from './problems';
import { problemOf } from './responses';
import { dispatchRequest } from './router';
import { createRouteHandlers } from './routes';
import { STREAM_TIMING, type StreamTiming } from './stream';

export interface ApiHandlerOptions {
  /** The capabilities of the deployment. The service is the source of them when it is present. */
  capabilities?: RunCapabilities;
  /** The research service. Without it, each operation of a run answers `500 internal_error`. */
  service?: ResearchService;
  /** The times of the event stream. Omitted values are those of `STREAM_TIMING`. */
  stream?: Partial<StreamTiming>;
  /** The API key of the deployment. `null` serves an open API. Omit it to read `DEEP_SPRINTER_API_KEY`. */
  apiKey?: string | null;
  /** A value of `production` requires an API key. Default: `NODE_ENV`. */
  environment?: string;
}

const DEFAULT_CAPABILITIES: RunCapabilities = {
  defaultWriterLabel: process.env.RESEARCH_MODEL ?? 'qwen-3.8-27b',
  writerModes: process.env.FRONTIER_MODEL ? ['default', 'sota'] : ['default'],
  sotaAvailable: Boolean(process.env.FRONTIER_MODEL),
  limits: {
    fast: {
      maxCostUsd: Number(process.env.RESEARCH_FAST_MAX_COST_USD ?? 0.35),
      maxWallClockMs: Number(process.env.RESEARCH_FAST_WALL_CLOCK_MS ?? 60_000),
      evidenceDeadlineMs: Number(process.env.RESEARCH_FAST_EVIDENCE_DEADLINE_MS ?? 8_000),
    },
    deep: {
      maxCostUsd: Number(process.env.RESEARCH_DEEP_MAX_COST_USD ?? 1.5),
      maxWallClockMs: Number(process.env.RESEARCH_DEEP_WALL_CLOCK_MS ?? 120_000),
      evidenceDeadlineMs: Number(process.env.RESEARCH_DEEP_EVIDENCE_DEADLINE_MS ?? 20_000),
    },
  },
};

function resolveAuth(options: ApiHandlerOptions): ApiAuth {
  return {
    apiKey: options.apiKey === undefined ? process.env[API_KEY_VARIABLE]?.trim() || null : options.apiKey,
    production: (options.environment ?? process.env.NODE_ENV) === 'production',
  };
}

export function createApiHandler(options: ApiHandlerOptions = {}) {
  const handlers = createRouteHandlers(
    options.capabilities ?? DEFAULT_CAPABILITIES,
    options.stream === undefined ? STREAM_TIMING : { ...STREAM_TIMING, ...options.stream },
    options.service,
  );
  const auth = resolveAuth(options);

  return async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      return await dispatchRequest(request, url, handlers, auth);
    } catch (error) {
      return problemResponse(problemOf(error), url.pathname);
    }
  };
}

if (import.meta.main) {
  // Without `hostname`, Bun listens on each interface. An empty `HOST` keeps the API on loopback, so only this machine reaches it.
  const hostname = process.env.HOST?.trim() || '127.0.0.1';
  const port = Number(process.env.PORT ?? 3001);
  const server = Bun.serve({
    hostname,
    port,
    fetch: createApiHandler(),
  });
  console.log(`deep-sprinter API listening on ${server.url.origin}`);
}
