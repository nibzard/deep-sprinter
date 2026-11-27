import type { RunCapabilities } from '../research/runs/index';
import openapiDocument from './openapi.json';
import { notImplemented } from './problems';
import type { RouteHandlers } from './router';
import {
  parseEventCursor,
  parseLimit,
  readJsonBody,
  requireIdempotencyKey,
  validateCreateRunRequest,
} from './schemas';

export function createRouteHandlers(capabilities: RunCapabilities): RouteHandlers {
  return {
    getHealth: () => Response.json({ ok: true, service: 'deep-sprinter' }),

    getOpenApiDocument: () =>
      new Response(`${JSON.stringify(openapiDocument, null, 2)}\n`, {
        headers: { 'Content-Type': 'application/json' },
      }),

    getCapabilities: () => Response.json(capabilities),

    createRun: async ({ request }) => {
      validateCreateRunRequest(await readJsonBody(request));
      requireIdempotencyKey(request);
      throw notImplemented('createRun');
    },

    listRuns: ({ url }) => {
      parseLimit(url.searchParams.get('limit'));
      throw notImplemented('listRuns');
    },

    getRun: () => {
      throw notImplemented('getRun');
    },

    deleteRun: () => {
      throw notImplemented('deleteRun');
    },

    listSources: () => {
      throw notImplemented('listSources');
    },

    listEvents: ({ url }) => {
      parseEventCursor(url.searchParams.get('after'));
      parseLimit(url.searchParams.get('limit'));
      throw notImplemented('listEvents');
    },

    streamRunEvents: ({ request, url }) => {
      parseEventCursor(url.searchParams.get('after'));
      parseEventCursor(request.headers.get('Last-Event-ID'), 'Last-Event-ID');
      throw notImplemented('streamRunEvents');
    },

    getReport: () => {
      throw notImplemented('getReport');
    },

    finalizeRun: () => {
      throw notImplemented('finalizeRun');
    },

    cancelRun: () => {
      throw notImplemented('cancelRun');
    },
  };
}
