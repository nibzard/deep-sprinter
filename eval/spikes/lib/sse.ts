export interface SseEvent {
  data: string;
  atMs: number;
}

export interface SseHooks {
  onEvent: (event: SseEvent) => void;
  onChunk?: (atMs: number) => void;
  now: () => number;
}

export async function readSse(body: ReadableStream<Uint8Array>, hooks: SseHooks): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = (atMs: number) => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    hooks.onEvent({ data, atMs });
  };

  const line = (raw: string, atMs: number) => {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text === "") {
      dispatch(atMs);
    } else if (text.startsWith("data:")) {
      dataLines.push(text.slice(5).replace(/^ /, ""));
    }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const atMs = hooks.now();
    hooks.onChunk?.(atMs);
    let cut = buffer.indexOf("\n");
    while (cut >= 0) {
      line(buffer.slice(0, cut), atMs);
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer) line(buffer, hooks.now());
  dispatch(hooks.now());
}
