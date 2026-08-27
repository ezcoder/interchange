import { describe, expect, test } from "bun:test";
import type { MessageTransport } from "@intx/types/runtime";
import {
  bindRuntimeCapability,
  createRuntimeCapabilityToken,
} from "@intx/types/runtime-extensions";

import { createHarnessRuntimeCapabilities } from "./runtime-capabilities";

// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- test-only stand-in; factory never calls these methods
const stubTransport = {} as unknown as MessageTransport;
const echoToken = createRuntimeCapabilityToken<{ echo(value: string): string }>(
  "reference.echo.v1",
);

describe("createHarnessRuntimeCapabilities", () => {
  test("resolves the supplied core transport reference", () => {
    const capabilities = createHarnessRuntimeCapabilities({
      transport: stubTransport,
    });

    expect(capabilities.resolve("mail.transport")).toBe(stubTransport);
  });

  test("passes an extension-owned typed capability through unchanged", () => {
    const echo = { echo: (value: string) => value };
    const capabilities = createHarnessRuntimeCapabilities({
      transport: stubTransport,
      extensions: [bindRuntimeCapability(echoToken, echo)],
    });

    expect(capabilities.resolve(echoToken)).toBe(echo);
  });

  test("fails closed when an extension capability was not supplied", () => {
    const capabilities = createHarnessRuntimeCapabilities({
      transport: stubTransport,
    });

    expect(() => capabilities.resolve(echoToken)).toThrow(
      /not provided by the host/,
    );
  });
});
