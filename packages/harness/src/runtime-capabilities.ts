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
import type { XcodeExecutionExtension } from "@intx/types/xcode-execution";

export interface HarnessRuntimeCapabilitiesOptions {
  transport: MessageTransport;
  /** Optional process-isolated Xcode executor supplied by the host. */
  xcodeExecution?: XcodeExecutionExtension;
}

export function createHarnessRuntimeCapabilities(
  opts: HarnessRuntimeCapabilitiesOptions,
): RuntimeCapabilities {
  return createRuntimeCapabilities({
    "mail.transport": opts.transport,
    ...(opts.xcodeExecution === undefined
      ? {}
      : { "xcode.execution.v1": opts.xcodeExecution }),
  });
}
