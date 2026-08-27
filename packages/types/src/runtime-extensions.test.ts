import { describe, expect, test } from "bun:test";

import { createRuntimeCapabilities } from "./runtime-capabilities";
import {
  bindRuntimeCapability,
  createRuntimeCapabilityToken,
  type RuntimeExtensionDescriptor,
} from "./runtime-extensions";

interface EchoCapability {
  echo(value: string): string;
}

const ECHO = createRuntimeCapabilityToken<EchoCapability>("reference.echo.v1");
const descriptor: RuntimeExtensionDescriptor = {
  id: "reference.echo",
  version: "1.0.0",
  capabilities: [ECHO.key],
};

describe("runtime extension substrate", () => {
  test("resolves an extension-owned typed capability without editing core", () => {
    const echo: EchoCapability = { echo: (value) => value };
    const capabilities = createRuntimeCapabilities({}, [
      bindRuntimeCapability(ECHO, echo),
    ]);

    expect(descriptor.capabilities).toEqual(["reference.echo.v1"]);
    expect(capabilities.resolve(ECHO).echo("generic")).toBe("generic");
  });

  test("rejects duplicate and malformed capability identities", () => {
    const echo: EchoCapability = { echo: (value) => value };
    expect(() =>
      createRuntimeCapabilities({}, [
        bindRuntimeCapability(ECHO, echo),
        bindRuntimeCapability(ECHO, echo),
      ]),
    ).toThrow(/provided more than once/);
    expect(() => createRuntimeCapabilityToken("Not Valid")).toThrow(
      /Invalid runtime capability key/,
    );
  });
});
