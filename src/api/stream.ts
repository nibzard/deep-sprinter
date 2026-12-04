import { isTerminalStatus } from '../research/runs/index';
import { ServiceError, type RunEvent, type RunSnapshot } from '../service/index';
import { EVENT_PAGE, publicEvent } from './responses';

/** The times of a stream, in milliseconds. */
export interface StreamTiming {
  /** The time between two reads of the store while the stream waits for an event. */
  pollMs: number;
  /** The time for which the stream collects the new events of a run before it sends them in one write. */
  batchMs: number;
  /** The time without a write after which the stream sends a heartbeat. The server gets `idleTimeoutOf(heartbeatMs)`. */
  heartbeatMs: number;
}

/** How many intervals of a heartbeat the idle timeout of the server takes. */
const IDLE_HEARTBEATS = 6;

/**
 * The idle timeout of the server for a stream with heartbeats every `heartbeatMs`, in seconds. `Bun.serve` ends a
 * connection after that time with no data, and its default is 10 seconds. A stream that has no event writes one
 * heartbeat in each interval, so the timeout must take at least two. It takes six: a slow read of the store delays a
 * heartbeat, and a client that loses its stream reconnects from the `id` of its last event.
 */
export function idleTimeoutOf(heartbeatMs: number): number {
  return Math.max(2, Math.ceil((heartbeatMs * IDLE_HEARTBEATS) / 1000));
}

/** An event of a run reaches the client in `pollMs` to `pollMs + batchMs`, about 50 to 150 milliseconds. */
export const STREAM_TIMING: Readonly<StreamTiming> = Object.freeze({ pollMs: 50, batchMs: 100, heartbeatMs: 5_000 });

/** The headers of the stream response: the media type, and no cache and no proxy buffer (spec.md §8.2). */
export const STREAM_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  'X-Accel-Buffering': 'no',
});

/** The events of one run, as the stream reads them. */
export interface StreamSource {
  /** The events of the run with an `id` above `after`, at most `limit`, in ascending order of `id`. */
  events(after: number, limit: number): Promise<RunEvent[]>;
}

const TERMINAL = 'run.terminal';
const STATS = 'run.stats';
const HEARTBEAT = ': heartbeat\n\n';
const encoder = new TextEncoder();

/** One frame: the line `id:` with the event `id`, and the line `data:` with the event as JSON (spec.md §8.2). */
const frameOf = (event: RunEvent): string => `id: ${event.seq}\ndata: ${JSON.stringify(publicEvent(event))}\n\n`;
const framesOf = (events: readonly RunEvent[]): string => events.map(frameOf).join('');

/** The events of one write without the `run.stats` events that a later one replaces: its counts are the counts now. */
function withoutOldStats(events: readonly RunEvent[]): RunEvent[] {
  const lastStats = events.findLastIndex((event) => event.type === STATS);
  return events.filter((event, index) => event.type !== STATS || index === lastStats);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(signal.reason);
    setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

async function read(source: StreamSource, after: number, limit: number, signal: AbortSignal): Promise<RunEvent[]> {
  const page = await source.events(after, limit);
  signal.throwIfAborted();
  return page;
}

/**
 * The text of each write of the stream, in order. The first write is a heartbeat, so the response and its headers
 * leave at once: the server sends them with the first write of a stream.
 *
 * The replay sends each persisted event up to the event watermark of the opening snapshot, as the store keeps it: a
 * page of the replay ends at the watermark at the latest. Then the stream follows the log in pages. A full page says
 * that the stream is behind, and it goes out at once. A short page says that the stream is at the head of the log:
 * the stream then collects the events of the next `batchMs` and sends them in one write, without the `run.stats`
 * events that a later one replaces. A client that applies that write has the state that it has after each event of
 * the write.
 *
 * The server pulls one write at a time, and it pulls again when the client takes the write. A client that reads
 * slowly holds one page in this stream.
 */
async function* streamWrites(
  source: StreamSource,
  opening: RunSnapshot,
  cursor: number,
  timing: StreamTiming,
  signal: AbortSignal,
): AsyncGenerator<string> {
  yield HEARTBEAT;
  let lastWrite = Date.now();

  while (cursor < opening.eventWatermark) {
    const page = await read(source, cursor, Math.min(EVENT_PAGE, opening.eventWatermark - cursor), signal);
    if (page.length === 0) break;
    cursor = page[page.length - 1].seq;
    yield framesOf(page);
    lastWrite = Date.now();
  }
  // A run that ended has no event after its replay: the store appends `run.terminal` with the terminal status.
  if (isTerminalStatus(opening.status)) return;

  for (;;) {
    const began = Date.now();
    const page = await read(source, cursor, EVENT_PAGE, signal);
    if (page.length === 0) {
      if (Date.now() - lastWrite >= timing.heartbeatMs) {
        yield HEARTBEAT;
        lastWrite = Date.now();
      }
      await sleep(Math.max(0, timing.pollMs - (Date.now() - began)), signal);
      continue;
    }

    const atHead = page.length < EVENT_PAGE;
    let batch = page;
    if (atHead) {
      await sleep(Math.max(0, timing.batchMs - (Date.now() - began)), signal);
      batch = [...page, ...(await read(source, page[page.length - 1].seq, EVENT_PAGE, signal))];
    }
    cursor = batch[batch.length - 1].seq;
    yield framesOf(atHead ? withoutOldStats(batch) : page);
    lastWrite = Date.now();
    if (batch[batch.length - 1].type === TERMINAL) return;
  }
}

/**
 * The body of the stream response. `closed` ends the stream: the server aborts the signal of the request when the
 * client goes away. The run does not depend on the stream, so the end of a stream changes nothing in the run.
 */
export function eventStream(
  source: StreamSource,
  opening: RunSnapshot,
  cursor: number,
  timing: StreamTiming,
  closed: AbortSignal,
): ReadableStream<Uint8Array> {
  const own = new AbortController();
  const signal = AbortSignal.any([closed, own.signal]);
  const writes = streamWrites(source, opening, cursor, timing, signal);

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) return;
      try {
        const next = await writes.next();
        if (next.done) {
          if (!signal.aborted) controller.close();
          return;
        }
        if (!signal.aborted) controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        // The stream ends without an error on the wire. The client reconnects from the `id` of its last event.
        if (!signal.aborted) {
          // The API read the run before the stream opened, so a read that refuses with `not_found` comes after a
          // delete of the run. That end is the result of the delete and no error: one line at the level `info`.
          if (error instanceof ServiceError && error.code === 'not_found') console.info(`Event stream ended: the run "${opening.id}" does not exist.`);
          else console.error('Event stream ended by an error', error);
          controller.close();
        }
      }
    },
    cancel() {
      own.abort(new DOMException('The client closed the stream', 'AbortError'));
    },
  });
}
