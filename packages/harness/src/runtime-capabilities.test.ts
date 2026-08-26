import { describe, test, expect } from "bun:test";
import type { MessageTransport } from "@intx/types/runtime";
import type { XcodeExecutionExtension } from "@intx/types/xcode-execution";

import { createHarnessRuntimeCapabilities } from "./runtime-capabilities";

// Minimal stand-in for MessageTransport. The factory passes the handle
// through; it does not invoke any methods on it.
// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- test-only stand-in; factory never calls these methods
const stubTransport = {} as unknown as MessageTransport;

const stubXcodeExecution: XcodeExecutionExtension = {
  contractVersion: "1.0",
  execute: () => Promise.reject(new Error("not invoked")),
  cancel: () => Promise.reject(new Error("not invoked")),
};

describe("createHarnessRuntimeCapabilities", () => {
  test("resolve('mail.transport') returns the supplied transport reference", () => {
    const capabilities = createHarnessRuntimeCapabilities({
      transport: stubTransport,
    });

    expect(capabilities.resolve("mail.transport")).toBe(stubTransport);
  });

  test("resolves an explicitly supplied Xcode execution extension", () => {
    const capabilities = createHarnessRuntimeCapabilities({
      transport: stubTransport,
      xcodeExecution: stubXcodeExecution,
    });

    expect(capabilities.resolve("xcode.execution.v1")).toBe(stubXcodeExecution);
  });

  test("fails closed when the host does not supply Xcode execution", () => {
    const capabilities = createHarnessRuntimeCapabilities({
      transport: stubTransport,
    });

    expect(() => capabilities.resolve("xcode.execution.v1")).toThrow(
      /not provided by the host/,
    );
  });
});
