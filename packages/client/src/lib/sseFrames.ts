/**
 * Server-sent event framing for streams read through `fetch`, which is how a
 * stream travels over both direct HTTP and the encrypted relay transport.
 */

export interface SseFrame {
  event: string;
  /** The joined `data:` lines, or null for a frame that carries none. */
  data: string | null;
}

function nextSseBoundary(buffer: string): { index: number; length: number } {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf === -1 && crlf === -1) return { index: -1, length: 0 };
  if (lf !== -1 && (crlf === -1 || lf < crlf)) return { index: lf, length: 2 };
  return { index: crlf, length: 4 };
}

/** One frame's event name and data; comments and blank lines drop. */
function parseSseFrame(raw: string): SseFrame {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  return { event, data: dataLines.length ? dataLines.join("\n") : null };
}

/**
 * Read frames until the stream ends, `signal` aborts, or `onFrame` returns a
 * value other than null or undefined, which ends the read and is returned.
 * Returns null when the stream ends by itself.
 */
export async function readSseFrames<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onFrame: (frame: SseFrame) => T | null | undefined,
  signal: AbortSignal,
): Promise<T | null> {
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done || signal.aborted) return null;
    buffer += decoder.decode(chunk.value, { stream: true });
    let boundary = nextSseBoundary(buffer);
    while (boundary.index !== -1) {
      const frame = parseSseFrame(buffer.slice(0, boundary.index));
      buffer = buffer.slice(boundary.index + boundary.length);
      const exit = onFrame(frame);
      if (exit !== null && exit !== undefined) return exit;
      boundary = nextSseBoundary(buffer);
    }
  }
}
