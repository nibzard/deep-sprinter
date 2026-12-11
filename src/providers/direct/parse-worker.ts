// ABOUTME: Parses one HTML page to Markdown in a thread of its own: the script of a thread of `ParsePool`.
// ABOUTME: It receives a page and sends back its Markdown or the message of its error. It makes no call.
import { parentPort } from 'node:worker_threads';
import { markdownOf } from './markdown';

// Defuddle writes its internal errors, and at times a part of the page, to the console. A result of the parse states
// what a reader can use, so these lines stay out of the log of the process.
const INTERNAL = /^(Defuddle|Error converting HTML to Markdown:|Problematic content:)/;
for (const level of ['error', 'warn', 'log', 'info'] as const) {
  console[level] = (...args: unknown[]): void => {
    if (INTERNAL.test(String(args[0]))) return;
    process.stderr.write(`${args.map(String).join(' ')}\n`);
  };
}

const port = parentPort;
if (port !== null) {
  port.on('message', (page: { id: number; html: string; url: string }) => {
    markdownOf(page.html, page.url).then(
      (markdown) => port.postMessage({ id: page.id, page: markdown ?? null }),
      (error: unknown) => port.postMessage({ id: page.id, error: error instanceof Error ? error.message : String(error) }),
    );
  });
}
