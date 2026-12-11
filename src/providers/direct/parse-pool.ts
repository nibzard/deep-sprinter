// ABOUTME: A pool of threads that parse HTML pages to Markdown, so that the thread of the worker process stays free for its calls.
// ABOUTME: A parse takes the processor for tenths of a second. The pool gives each page to a free thread and keeps the other pages in a queue.
import { Worker } from 'node:worker_threads';
import type { PageMarkdown } from './markdown';

/** The number of threads of the pool. Each thread parses one page at a time. */
export const PARSE_THREADS = 4;

interface ParseJob {
  readonly id: number;
  readonly html: string;
  readonly url: string;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  resolve(page: PageMarkdown | undefined): void;
  reject(reason: unknown): void;
}

interface ParseMessage {
  readonly id: number;
  readonly page?: PageMarkdown | null;
  readonly error?: string;
}

interface ParseThread {
  readonly worker: Worker;
  job: ParseJob | undefined;
}

const CLOSED = 'The pool of parse threads is closed.';
const ENDED = 'The parse thread ended before it parsed the page.';

/** The error that ends a parse whose signal fired. The reason of the signal is that error when it is one. */
function endedBy(signal: AbortSignal): unknown {
  return signal.reason instanceof Error ? signal.reason : new Error('The parse ended before it gave a result.');
}

function release(job: ParseJob): void {
  job.signal?.removeEventListener('abort', job.onAbort);
}

export class ParsePool {
  private readonly threads: ParseThread[] = [];
  private readonly queue: ParseJob[] = [];
  private nextId = 1;
  private closed = false;

  constructor(private readonly size: number = PARSE_THREADS) {}

  /**
   * Parses one page. The promise gives the Markdown of the page, or `undefined` when the page gives no main content.
   * When `signal` fires, the parse ends with the error of the signal: a page that waits goes out of the queue, and a
   * thread that parses the page ends, so that a page that takes too long holds no thread.
   */
  parse(html: string, url: string, signal?: AbortSignal): Promise<PageMarkdown | undefined> {
    if (this.closed) return Promise.reject(new Error(CLOSED));
    if (signal?.aborted) return Promise.reject(endedBy(signal));
    // The threads start at the first page, so that a process that reads no page starts none.
    if (this.threads.length === 0) this.threads.push(...Array.from({ length: this.size }, () => this.spawn()));
    return new Promise<PageMarkdown | undefined>((resolve, reject) => {
      const job: ParseJob = { id: this.nextId++, html, url, signal, onAbort: () => this.end(job), resolve, reject };
      signal?.addEventListener('abort', job.onAbort, { once: true });
      const free = this.threads.find((thread) => thread.job === undefined);
      if (free === undefined) this.queue.push(job);
      else this.start(free, job);
    });
  }

  /** Ends the pool. A parse that waits ends without a result, and each thread ends. */
  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.queue.splice(0)) {
      release(job);
      job.reject(new Error(CLOSED));
    }
    await Promise.all(this.threads.map(({ worker }) => worker.terminate()));
  }

  private spawn(): ParseThread {
    const thread: ParseThread = { worker: new Worker(new URL('./parse-worker.ts', import.meta.url)), job: undefined };
    // A thread keeps its process alive while it runs. The threads of the pool do not: the process ends when its own work ends.
    thread.worker.unref();
    // An error that the thread does not catch ends the thread. The end of the thread does the rest.
    thread.worker.on('error', () => undefined);
    thread.worker.on('message', (message: ParseMessage) => this.answered(thread, message));
    thread.worker.on('exit', () => this.exited(thread));
    return thread;
  }

  private start(thread: ParseThread, job: ParseJob): void {
    thread.job = job;
    thread.worker.postMessage({ id: job.id, html: job.html, url: job.url });
  }

  private answered(thread: ParseThread, message: ParseMessage): void {
    const job = thread.job;
    // The answer of a parse that its signal ended belongs to no job.
    if (job === undefined || message.id !== job.id) return;
    thread.job = undefined;
    release(job);
    if (message.error !== undefined) job.reject(new Error(message.error));
    else job.resolve(message.page ?? undefined);
    this.handOver(thread);
  }

  private exited(thread: ParseThread): void {
    if (this.closed) return;
    const job = thread.job;
    thread.job = undefined;
    if (job !== undefined) {
      release(job);
      // The signal of the parse ended its thread, so the parse ends with the reason of that signal.
      job.reject(job.signal?.aborted === true ? endedBy(job.signal) : new Error(ENDED));
    }
    // The thread ended because its page made it fail or took too long. A new thread takes its place.
    const replacement = this.spawn();
    this.threads[this.threads.indexOf(thread)] = replacement;
    this.handOver(replacement);
  }

  /** The page that waited longest goes to the thread that became free. */
  private handOver(thread: ParseThread): void {
    const job = this.queue.shift();
    if (job !== undefined) this.start(thread, job);
  }

  private end(job: ParseJob): void {
    const signal = job.signal;
    if (signal === undefined) return;
    const waiting = this.queue.indexOf(job);
    if (waiting !== -1) {
      this.queue.splice(waiting, 1);
      release(job);
      job.reject(endedBy(signal));
      return;
    }
    // A parse that takes too long holds its thread. The thread ends, and that end ends the parse.
    void this.threads.find((thread) => thread.job === job)?.worker.terminate();
  }
}
