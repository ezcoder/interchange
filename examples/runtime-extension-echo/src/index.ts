import {
  bindRuntimeCapability,
  createRuntimeCapabilityToken,
  type RuntimeExtension,
} from "@intx/types/runtime-extensions";

export interface EchoCapability {
  echo(value: string): string;
}

export const ECHO_CAPABILITY =
  createRuntimeCapabilityToken<EchoCapability>("reference.echo.v1");

/** Trivial non-product extension proving that the substrate is generic. */
export function createEchoExtension(): RuntimeExtension {
  const echo: EchoCapability = { echo: (value) => value };
  return {
    descriptor: {
      id: "reference.echo",
      version: "1.0.0",
      capabilities: [ECHO_CAPABILITY.key],
    },
    capabilities: [bindRuntimeCapability(ECHO_CAPABILITY, echo)],
  };
}
