// Server-Sent Events byte stream parser.
//
// Converts a ReadableStream<Uint8Array> (the raw HTTP response body) into an
// AsyncIterable<string> of SSE data payloads. Each yielded string is the
// value of one `data:` field. Comments (`:`) and blank-line separators are
// consumed internally. The `[DONE]` sentinel (OpenAI convention) terminates
// the iteration.
//
// The parser buffers incomplete lines across chunk boundaries so split chunks
// are handled correctly regardless of where chunk boundaries fall.
//
// When a `signal` is supplied, each `reader.read()` races against the signal so
// a stalled stream is broken even if the underlying fetch body does not reject
// its pending read on abort. Without this, a half-open connection (TCP keep-
// alive that never delivers another byte, an intermediary proxy holding the
// stream open) leaves `reader.read()` pending forever, and the harness's
// inactivity/total timeout — which only aborts the signal — can never surface a
// terminal event, hanging the whole reactor. Racing the read guarantees the
// loop throws on abort so the caller's catch can yield the timeout error.

const decoder = new TextDecoder();

class SSEAbortError extends Error {
  constructor() {
    super("SSE read aborted");
    this.name = "SSEAbortError";
  }
}

export async function* parseSSE(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<string> {
  const reader = stream.getReader();
  let buffer = "";

  // Resolve to a sentinel on abort so a pending read does not outlive the
  // signal. Installed once and reused across reads; the listener is removed in
  // the `finally` below.
  let abortReject: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return;
    if (signal.aborted) {
      reject(new SSEAbortError());
      return;
    }
    abortReject = () => reject(new SSEAbortError());
    signal.addEventListener("abort", abortReject, { once: true });
  });
  // Swallow the abort rejection if no read is currently awaiting it, so it does
  // not surface as an unhandled rejection.
  abortPromise.catch(() => undefined);

  try {
    while (true) {
      if (signal?.aborted) throw new SSEAbortError();
      const { done, value } =
        signal === undefined
          ? await reader.read()
          : await Promise.race([reader.read(), abortPromise]);

      if (done) {
        // Flush any remaining content in the buffer as a final line.
        if (buffer.length > 0) {
          const payload = extractDataPayload(buffer);
          if (payload !== null) {
            yield payload;
          }
        }
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      // Process all complete lines (lines terminated by \n).
      // A line ending in \r\n counts as terminated at the \n.
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);

        // Strip trailing \r for CRLF line endings.
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        // Blank lines and comment lines are ignored.
        if (line === "" || line.startsWith(":")) {
          continue;
        }

        const payload = extractDataPayload(line);
        if (payload === null) {
          continue;
        }

        if (payload === "[DONE]") {
          return;
        }

        yield payload;
      }
    }
  } finally {
    if (signal !== undefined && abortReject !== null) {
      signal.removeEventListener("abort", abortReject);
    }
    // If we are leaving because of an abort, the reader may still hold a pending
    // read against a body that never settles; cancel it so the underlying
    // connection is torn down rather than leaked. `releaseLock()` throws while a
    // read is still outstanding, so on the abort path cancel and skip the
    // release (cancel detaches the stream anyway).
    if (signal?.aborted) {
      reader.cancel().catch(() => undefined);
    } else {
      reader.releaseLock();
    }
  }
}

function extractDataPayload(line: string): string | null {
  if (line.startsWith("data:")) {
    // The spec allows an optional space after the colon.
    const raw = line.slice(5);
    return raw.startsWith(" ") ? raw.slice(1) : raw;
  }
  return null;
}
