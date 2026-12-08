// ABOUTME: The in-flight gate of one inference runtime: at most `limit` requests of the process run on the server at the same time.
// ABOUTME: Generation and decisions that share one accelerator share one gate (spec.md §5.4), and a request keeps its place until its body ends.

/** The client that sends a request. It has the signature of the client of the runtime. */
export type Transport = (endpoint: string, init: RequestInit) => Promise<Response>;

export interface RuntimeGate {
  /** The most requests that run at the same time. */
  readonly limit: number;
  /** The requests that run now. */
  inFlight(): number;
  /** The requests that wait for a place now. */
  waiting(): number;
  /** The client that waits for a place before it sends a request through `transport`. */
  wrap(transport: Transport): Transport;
}

/**
 * Makes the gate of one runtime. A request waits in the order of its arrival. A request whose signal aborts while it
 * waits leaves the queue and fails with the reason of the signal. A request keeps its place until the consumer reads
 * the end of the body, cancels the body, or the body fails: a streamed answer occupies the server until its end.
 */
export function createRuntimeGate(limit: number): RuntimeGate {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`The limit of a runtime gate must be an integer of 1 or more, not ${limit}.`);
  let running = 0;
  const queue: (() => void)[] = [];

  function release(): void {
    const next = queue.shift();
    if (next === undefined) running -= 1;
    else next();
  }

  function acquire(signal: AbortSignal | null | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (running < limit) {
      running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const admit = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const index = queue.indexOf(admit);
        if (index >= 0) queue.splice(index, 1);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(admit);
    });
  }

  /** The response with a body that gives the place back once, at its end. */
  function held(response: Response, done: () => void): Response {
    const body = response.body;
    if (body === null) {
      done();
      return response;
    }
    const reader = body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done: ended, value } = await reader.read();
          if (ended) {
            done();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          done();
          controller.error(error);
        }
      },
      async cancel(reason) {
        done();
        await reader.cancel(reason);
      },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  return {
    limit,
    inFlight: () => running,
    waiting: () => queue.length,
    wrap(transport: Transport): Transport {
      return async (endpoint, init) => {
        await acquire(init.signal);
        let released = false;
        const done = (): void => {
          if (released) return;
          released = true;
          release();
        };
        try {
          return held(await transport(endpoint, init), done);
        } catch (error) {
          done();
          throw error;
        }
      };
    },
  };
}
