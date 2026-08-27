import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { type } from "arktype";

import {
  verifyXcodeExecutionCancelAcknowledgementAuthentication,
  verifyXcodeExecutionResultAuthentication,
} from "./xcode-execution-auth";
import { hexDecode } from "@intx/types";
import {
  bindRuntimeCapability,
  type RuntimeCapabilityBinding,
  type RuntimeExtension,
} from "@intx/types/runtime-extensions";
import {
  AGENT_FLIGHT_XCODE_EXTENSION_DESCRIPTOR,
  getXcodeExecutionResultConformanceIssues,
  XCODE_EXECUTION_CAPABILITY,
  XCODE_EXECUTION_CONTRACT_VERSION,
  XcodeExecutionCancelAcknowledgement,
  type XcodeExecutionCancelRequest,
  type XcodeExecutionExtension,
  type XcodeExecutionRequest,
  XcodeExecutionResult,
} from "./xcode-execution";

import { readXcodeExtensionEnrollment } from "./xcode-extension-enrollment";

const ReadyFrame = type({
  "+": "reject",
  kind: "'ready'",
  contractVersion: "'1.0'",
  keyId: "string",
  publicKeyHex: /^[0-9a-f]{64}$/,
  executionMode: "'disabled' | 'simulator_only'",
});
const ErrorFrame = type({
  "+": "reject",
  kind: "'response'",
  id: "string",
  ok: "false",
  errorCode: "'invalid_frame' | 'internal_error'",
});
const ExecuteResponse = type({
  "+": "reject",
  kind: "'response'",
  id: "string",
  ok: "true",
  method: "'execute'",
  result: XcodeExecutionResult,
});
const CancelResponse = type({
  "+": "reject",
  kind: "'response'",
  id: "string",
  ok: "true",
  method: "'cancel'",
  acknowledgement: XcodeExecutionCancelAcknowledgement,
});
const ResponseFrame = ErrorFrame.or(ExecuteResponse).or(CancelResponse);

const DEFAULT_CHILD_BINARY = fileURLToPath(
  import.meta.resolve("../bin/xcode-execution-child"),
);

export interface XcodeExecutionExtensionHost extends RuntimeExtension {
  readonly descriptor: typeof AGENT_FLIGHT_XCODE_EXTENSION_DESCRIPTOR;
  readonly capabilities: readonly RuntimeCapabilityBinding<XcodeExecutionExtension>[];
  /** Compatibility handle for pre-containment hosts. */
  readonly extension: XcodeExecutionExtension;
  close(): Promise<void>;
}

type Pending =
  | {
      readonly kind: "execute";
      readonly request: XcodeExecutionRequest;
      readonly resolve: (result: XcodeExecutionResult) => void;
      readonly reject: (cause: unknown) => void;
    }
  | {
      readonly kind: "cancel";
      readonly request: XcodeExecutionCancelRequest;
      readonly resolve: (
        acknowledgement: XcodeExecutionCancelAcknowledgement,
      ) => void;
      readonly reject: (cause: unknown) => void;
    };

export async function createProcessIsolatedXcodeExecutionExtension(opts: {
  enrollmentPath: string;
  childBinary?: string;
  bunExecutable?: string;
  startupTimeoutMs?: number;
}): Promise<XcodeExecutionExtensionHost> {
  const enrollment = await readXcodeExtensionEnrollment(opts.enrollmentPath);
  const trustedExtensionKey = {
    keyId: enrollment.extension.keyId,
    publicKey: hexDecode(enrollment.extension.publicKeyHex),
  };
  const child = Bun.spawn(
    [
      opts.bunExecutable ?? process.execPath,
      opts.childBinary ?? DEFAULT_CHILD_BINARY,
      opts.enrollmentPath,
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: {},
    },
  );
  const pending = new Map<string, Pending>();
  let writeChain: Promise<void> = Promise.resolve();
  let closed = false;
  let readyResolve: (() => void) | undefined;
  let readyReject: ((cause: unknown) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  function failAll(cause: unknown): void {
    if (closed) return;
    closed = true;
    readyReject?.(cause);
    for (const operation of pending.values()) operation.reject(cause);
    pending.clear();
  }

  void (async () => {
    try {
      for await (const line of readLines(child.stdout)) {
        const raw: unknown = JSON.parse(line);
        const readyFrame = ReadyFrame(raw);
        if (!(readyFrame instanceof type.errors)) {
          if (
            readyFrame.keyId !== enrollment.extension.keyId ||
            readyFrame.publicKeyHex !== enrollment.extension.publicKeyHex
          ) {
            throw new Error(
              "Xcode extension child identity does not match enrollment",
            );
          }
          readyResolve?.();
          continue;
        }

        const response = ResponseFrame(raw);
        if (response instanceof type.errors) {
          throw new Error("Xcode extension child emitted an invalid IPC frame");
        }
        const operation = pending.get(response.id);
        if (operation === undefined) continue;
        pending.delete(response.id);
        if (!response.ok) {
          operation.reject(
            new Error(
              `Xcode extension child rejected IPC: ${response.errorCode}`,
            ),
          );
          continue;
        }
        if (response.method === "execute" && operation.kind === "execute") {
          if (
            !verifyXcodeExecutionResultAuthentication(
              response.result,
              trustedExtensionKey,
            )
          ) {
            operation.reject(
              new Error(
                "Xcode extension child returned an unauthenticated result",
              ),
            );
            continue;
          }
          const issues = getXcodeExecutionResultConformanceIssues(
            operation.request,
            response.result,
          );
          if (issues.length > 0) {
            operation.reject(
              new Error(
                `Xcode extension result failed conformance: ${issues.join(",")}`,
              ),
            );
            continue;
          }
          operation.resolve(response.result);
          continue;
        }
        if (response.method === "cancel" && operation.kind === "cancel") {
          if (
            !verifyXcodeExecutionCancelAcknowledgementAuthentication(
              response.acknowledgement,
              trustedExtensionKey,
            )
          ) {
            operation.reject(
              new Error(
                "Xcode extension child returned an unauthenticated cancellation acknowledgement",
              ),
            );
            continue;
          }
          if (
            response.acknowledgement.cancelRequestId !==
              operation.request.cancelRequestId ||
            response.acknowledgement.requestId !==
              operation.request.requestId ||
            response.acknowledgement.correlationId !==
              operation.request.correlationId ||
            response.acknowledgement.cancellationId !==
              operation.request.cancellationId
          ) {
            operation.reject(
              new Error(
                "Xcode extension child returned a mismatched cancellation acknowledgement",
              ),
            );
            continue;
          }
          operation.resolve(response.acknowledgement);
          continue;
        }
        operation.reject(
          new Error("Xcode extension child response method mismatch"),
        );
      }
      failAll(new Error("Xcode extension child closed its IPC channel"));
    } catch (cause) {
      failAll(cause);
    }
  })();
  void child.exited.then((exitCode) => {
    if (!closed) {
      failAll(
        new Error(`Xcode extension child exited with code ${String(exitCode)}`),
      );
    }
  });

  const startupTimeout = setTimeout(() => {
    readyReject?.(new Error("Xcode extension child startup timed out"));
  }, opts.startupTimeoutMs ?? 5_000);
  try {
    await ready;
  } catch (cause) {
    child.kill("SIGKILL");
    throw cause;
  } finally {
    clearTimeout(startupTimeout);
  }

  function send(frame: unknown): Promise<void> {
    if (closed)
      return Promise.reject(new Error("Xcode extension host is closed"));
    const line = `${JSON.stringify(frame)}\n`;
    writeChain = writeChain.then(async () => {
      await child.stdin.write(line);
      await child.stdin.flush();
    });
    return writeChain;
  }

  const extension: XcodeExecutionExtension = {
    contractVersion: XCODE_EXECUTION_CONTRACT_VERSION,
    execute(request) {
      const id = `execute_${randomUUID()}`;
      return new Promise<XcodeExecutionResult>((resolve, reject) => {
        pending.set(id, { kind: "execute", request, resolve, reject });
        void send({ id, method: "execute", request }).catch((cause) => {
          pending.delete(id);
          reject(cause);
        });
      });
    },
    cancel(request) {
      const id = `cancel_${randomUUID()}`;
      return new Promise<XcodeExecutionCancelAcknowledgement>(
        (resolve, reject) => {
          pending.set(id, { kind: "cancel", request, resolve, reject });
          void send({ id, method: "cancel", request }).catch((cause) => {
            pending.delete(id);
            reject(cause);
          });
        },
      );
    },
  };

  return {
    descriptor: AGENT_FLIGHT_XCODE_EXTENSION_DESCRIPTOR,
    capabilities: [
      bindRuntimeCapability(XCODE_EXECUTION_CAPABILITY, extension),
    ],
    extension,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const operation of pending.values()) {
        operation.reject(new Error("Xcode extension host closed"));
      }
      pending.clear();
      child.stdin.end();
      child.kill("SIGTERM");
      await child.exited;
    },
  };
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
  } finally {
    reader.releaseLock();
  }
}
