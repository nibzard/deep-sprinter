/**
 * A raw client of the event stream: one socket and one HTTP/1.1 request that it writes itself. It reads the bytes as
 * they come (spec.md §8.2, §8.3), so the test sees each heartbeat, each frame and the end of the connection.
 */
import net from 'node:net';

/** One frame of the stream: the event of the line `data:`, and the time at which the client read the frame. */
export interface Frame {
  readonly id: number;
  readonly event: Record<string, unknown>;
  readonly at: number;
}

/** The status line and the headers of the response. */
export interface StreamHead {
  readonly status: number;
  readonly headers: Headers;
}

/** The frames and the heartbeats of the text of a body. Text that ends inside a frame is pending. */
function parse(body: string): { frames: Record<string, unknown>[]; heartbeats: number } {
  const frames: Record<string, unknown>[] = [];
  let heartbeats = 0;
  const parts = body.split('\n\n');
  parts.pop();
  for (const part of parts) {
    if (part === ': heartbeat') {
      heartbeats += 1;
      continue;
    }
    const [idLine, dataLine, ...more] = part.split('\n');
    const event = JSON.parse(dataLine.slice('data: '.length)) as Record<string, unknown>;
    // A frame is one line `id:` and one line `data:` (spec.md §8.2).
    if (!dataLine.startsWith('data: ') || idLine !== `id: ${String(event.id)}` || more.length > 0) {
      throw new Error(`A frame of the stream is not one line id and one line data:\n${part}`);
    }
    frames.push(event);
  }
  return { frames, heartbeats };
}

export class RawStream {
  private bytes: Buffer = Buffer.alloc(0);
  private responseHead: StreamHead | null = null;
  private bodyStart = 0;
  private chunked = false;
  private failure: Error | null = null;
  private ended = false;
  private frameCount = 0;
  private beatCount = 0;
  private readonly arrivals = new Map<number, number>();
  private readonly listeners = new Set<() => void>();
  private wake: (() => void) | null = null;

  private constructor(readonly path: string, private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.bytes = Buffer.concat([this.bytes, chunk]);
      this.readHead();
      this.change();
    });
    socket.on('close', () => {
      this.ended = true;
      this.change();
    });
    socket.on('error', (error) => {
      this.failure = error;
      this.ended = true;
      this.change();
    });
  }

  /** Opens a stream. The result comes with the head of the response. */
  static open(origin: string, path: string, headers: Record<string, string> = {}): Promise<RawStream> {
    const url = new URL(origin);
    const socket = net.connect({ host: url.hostname, port: Number(url.port || 80) });
    const stream = new RawStream(path, socket);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`The stream ${path} gave no head in 10 seconds.`));
      }, 10_000);
      stream.wake = () => {
        if (stream.responseHead !== null) {
          clearTimeout(timer);
          resolve(stream);
        } else if (stream.failure !== null) {
          clearTimeout(timer);
          reject(stream.failure);
        }
      };
      socket.once('connect', () => {
        const lines = [`GET ${path} HTTP/1.1`, `Host: ${url.host}`, 'Accept: text/event-stream', 'Connection: close', ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      });
    });
  }

  /** The status and the headers of the response. */
  head(): StreamHead {
    if (this.responseHead === null) throw new Error(`The stream ${this.path} gave no head.`);
    return this.responseHead;
  }

  /** `true` when the server ended the stream, or when the connection ended. */
  get closed(): boolean {
    return this.ended;
  }

  /** The body of the response that the client read so far, without the framing of HTTP. */
  body(): string {
    const bytes = this.bytes.subarray(this.bodyStart);
    if (!this.chunked) return bytes.toString('utf8');
    // The server sends a stream in chunks of HTTP/1.1: a line with a size in hexadecimal, the bytes, and an empty line.
    // The bytes of each chunk go together to the decoder: a character can end in the chunk after the one of its start.
    const data: Buffer[] = [];
    for (let at = 0; at < bytes.length; ) {
      const endOfSize = bytes.indexOf('\r\n', at);
      if (endOfSize === -1) break;
      const size = Number.parseInt(bytes.subarray(at, endOfSize).toString('latin1'), 16);
      if (!Number.isInteger(size) || size === 0 || bytes.length < endOfSize + 2 + size) break;
      data.push(bytes.subarray(endOfSize + 2, endOfSize + 2 + size));
      at = endOfSize + 2 + size + 2;
    }
    return Buffer.concat(data).toString('utf8');
  }

  /** Each frame that the client read, in its order. The time of a frame is that of the read that brought it. */
  frames(): Frame[] {
    const { frames, heartbeats } = parse(this.body());
    for (const frame of frames.slice(this.frameCount)) this.arrivals.set(frame.id as number, Date.now());
    this.frameCount = frames.length;
    this.beatCount = heartbeats;
    return frames.map((event) => ({ id: event.id as number, event, at: this.arrivals.get(event.id as number) as number }));
  }

  /** The heartbeats that the client read. */
  heartbeats(): number {
    this.frames();
    return this.beatCount;
  }

  /** The last lines of the text that the client read, for a message of a failed test. */
  tail(): string {
    return JSON.stringify(this.body().slice(-2_000));
  }

  /** Reads the stream for `ms` milliseconds. */
  async read(ms: number): Promise<RawStream> {
    await Bun.sleep(ms);
    return this;
  }

  /** Waits until `ready` accepts the stream. A stream that fails a parse throws at once. */
  async waitFor(ready: (stream: RawStream) => boolean, timeoutMs: number, what: string): Promise<RawStream> {
    if (!this.check(ready)) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.listeners.delete(listener);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        const listener = (): void => {
          if (this.check(ready)) done();
        };
        this.listeners.add(listener);
      });
      if (!this.check(ready)) throw new Error(`The stream did not give ${what} in ${timeoutMs} ms. It gave: ${this.tail()}`);
    }
    return this;
  }

  private check(ready: (stream: RawStream) => boolean): boolean {
    try {
      return ready(this);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** The client goes away. The socket ends with no message to the server. */
  close(): void {
    this.socket.destroy();
  }

  private readHead(): void {
    if (this.responseHead !== null) return;
    const text = this.bytes.toString('latin1');
    const end = text.indexOf('\r\n\r\n');
    if (end === -1) return;
    const [statusLine, ...lines] = text.slice(0, end).split('\r\n');
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(statusLine)?.[1]);
    if (!Number.isInteger(status)) throw new Error(`The first line of the response is not a status line: ${statusLine}`);
    const headers = new Headers(lines.map((line) => line.split(/:\s/, 2) as [string, string]));
    this.responseHead = { status, headers };
    this.bodyStart = end + 4;
    this.chunked = (headers.get('transfer-encoding') ?? '').toLowerCase().includes('chunked');
  }

  private change(): void {
    for (const listener of this.listeners) listener();
    this.wake?.();
  }
}
