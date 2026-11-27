import type { RunCapabilities } from '../research/runs/index';

export interface ApiHandlerOptions {
  capabilities?: RunCapabilities;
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

export function createApiHandler(options: ApiHandlerOptions = {}) {
  const capabilities = options.capabilities ?? DEFAULT_CAPABILITIES;

  return async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/healthz') {
      return Response.json({ ok: true, service: 'deep-sprinter' });
    }

    if (request.method === 'GET' && url.pathname === '/v1/capabilities') {
      return Response.json(capabilities);
    }

    return Response.json(
      {
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: `No route matched ${request.method} ${url.pathname}`,
      },
      { status: 404 },
    );
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3001);
  const server = Bun.serve({
    port,
    fetch: createApiHandler(),
  });
  console.log(`deep-sprinter API listening on http://127.0.0.1:${server.port}`);
}
