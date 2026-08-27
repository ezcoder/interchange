// Harness-side factory for the RuntimeCapabilities that tool packages consume.
// Core owns the mail capability; independently shipped runtime extensions pass
// typed bindings through the generic `extensions` seam.

import {
  createRuntimeCapabilities,
  type RuntimeCapabilities,
} from "@intx/types/runtime-capabilities";
import type { MessageTransport } from "@intx/types/runtime";
import type { RuntimeCapabilityBinding } from "@intx/types/runtime-extensions";

export interface HarnessRuntimeCapabilitiesOptions {
  transport: MessageTransport;
  /** Product-neutral extension capabilities composed by an alternate host. */
  extensions?: readonly RuntimeCapabilityBinding<unknown>[];
}

export function createHarnessRuntimeCapabilities(
  opts: HarnessRuntimeCapabilitiesOptions,
): RuntimeCapabilities {
  return createRuntimeCapabilities(
    { "mail.transport": opts.transport },
    opts.extensions ?? [],
  );
}
