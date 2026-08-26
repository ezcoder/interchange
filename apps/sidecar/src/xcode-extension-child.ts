import { type } from "arktype";

import {
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
} from "@intx/types/xcode-execution";

import { createProductionXcodeCommandExecutor } from "./xcode-command-executor";
import { createXcodeExecutionCore } from "./xcode-execution-core";
import { readXcodeExtensionEnrollment } from "./xcode-extension-enrollment";
import { verifyProductionXcodeHostEnrollment } from "./xcode-host-enrollment";

const MAX_IPC_LINE_BYTES = 2 * 1024 * 1024;
const IPCIdentifier = type(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const ExecuteFrame = type({
  "+": "reject",
  id: IPCIdentifier,
  method: "'execute'",
  request: XcodeExecutionRequest,
});
const CancelFrame = type({
  "+": "reject",
  id: IPCIdentifier,
  method: "'cancel'",
  request: XcodeExecutionCancelRequest,
});
const RequestFrame = ExecuteFrame.or(CancelFrame);

export async function runXcodeExtensionChild(
  configPath: string,
): Promise<void> {
  const enrollment = await readXcodeExtensionEnrollment(configPath);
  if (enrollment.executionMode === "simulator_only") {
    await verifyProductionXcodeHostEnrollment(enrollment);
  }
  const executor =
    enrollment.executionMode === "simulator_only"
      ? await createProductionXcodeCommandExecutor({
          storageDir: enrollment.storageDir,
        })
      : undefined;
  const core = await createXcodeExecutionCore({
    enrollment,
    ...(executor === undefined ? {} : { executor }),
  });
  const sink = Bun.stdout.writer();
  let writes: Promise<void> = Promise.resolve();

  function send(frame: unknown): Promise<void> {
    const line = `${JSON.stringify(frame)}\n`;
    writes = writes.then(async () => {
      await sink.write(line);
      await sink.flush();
    });
    return writes;
  }

  await send({
    kind: "ready",
    contractVersion: "1.0",
    keyId: enrollment.extension.keyId,
    publicKeyHex: enrollment.extension.publicKeyHex,
    executionMode: enrollment.executionMode,
  });

  for await (const line of readLines(Bun.stdin.stream())) {
    if (new TextEncoder().encode(line).byteLength > MAX_IPC_LINE_BYTES) {
      await send({
        kind: "response",
        id: "invalid_frame",
        ok: false,
        errorCode: "invalid_frame",
      });
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      await send({
        kind: "response",
        id: "invalid_frame",
        ok: false,
        errorCode: "invalid_frame",
      });
      continue;
    }
    const frame = RequestFrame(raw);
    if (frame instanceof type.errors) {
      await send({
        kind: "response",
        id: frameId(raw),
        ok: false,
        errorCode: "invalid_frame",
      });
      continue;
    }

    void (async () => {
      try {
        if (frame.method === "execute") {
          await send({
            kind: "response",
            id: frame.id,
            ok: true,
            method: "execute",
            result: await core.execute(frame.request),
          });
        } else {
          await send({
            kind: "response",
            id: frame.id,
            ok: true,
            method: "cancel",
            acknowledgement: await core.cancel(frame.request),
          });
        }
      } catch {
        await send({
          kind: "response",
          id: frame.id,
          ok: false,
          errorCode: "internal_error",
        });
      }
    })();
  }
  await writes;
  sink.end();
}

async function* readLines(
  stream: ReadableStream<Uint8Array>,
): AsyncIterableIterator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value !== undefined) {
        pending += decoder.decode(value, { stream: true });
        let newline = pending.indexOf("\n");
        while (newline >= 0) {
          const line = pending.slice(0, newline).replace(/\r$/, "");
          pending = pending.slice(newline + 1);
          if (line.length > 0) yield line;
          newline = pending.indexOf("\n");
        }
      }
      if (done) break;
    }
    pending += decoder.decode();
    if (pending.length > 0) yield pending;
  } finally {
    reader.releaseLock();
  }
}

function frameId(raw: unknown): string {
  if (
    raw !== null &&
    typeof raw === "object" &&
    "id" in raw &&
    typeof raw.id === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw.id)
  ) {
    return raw.id;
  }
  return "invalid_frame";
}
