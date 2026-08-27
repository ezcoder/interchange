// Harness-side factory for the RuntimeCapabilities that tool packages
// consume. The wrapper exists so callers (sidecar, alternate runtimes)
// pass a config object keyed by domain (`transport`) and the harness
// owns the translation to RuntimeCapabilityMap keys (`mail.transport`).
// When new capabilities are added, callers' shapes evolve through this
// wrapper, not at the call site.

import {
  createRuntimeCapabilities,
  type RuntimeCapabilities,
} from "@intx/types/runtime-capabilities";
import type { MessageTransport } from "@intx/types/runtime";
import type { RuntimeCapabilityBinding } from "@intx/types/runtime-extensions";
import type { XcodeExecutionExtension } from "@intx/types/xcode-execution";

export interface HarnessRuntimeCapabilitiesOptions {
  transport: MessageTransport;
  /** Product-neutral extension capabilities composed by the host. */
  extensions?: readonly RuntimeCapabilityBinding<unknown>[];
  /** @deprecated Use an extension-owned typed capability binding. */
  xcodeExecution?: XcodeExecutionExtension;
}

export function createHarnessRuntimeCapabilities(
  opts: HarnessRuntimeCapabilitiesOptions,
): RuntimeCapabilities {
  return createRuntimeCapabilities(
    {
      "mail.transport": opts.transport,
      ...(opts.xcodeExecution === undefined
        ? {}
        : { "xcode.execution.v1": opts.xcodeExecution }),
    },
    opts.extensions ?? [],
  );
}
