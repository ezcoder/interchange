// Typed registry of host-provided capabilities that tool packages request at
// handler-init. Built-in capabilities retain their canonical string overload;
// independently shipped extensions use typed RuntimeCapabilityToken values so
// product contracts do not have to augment or edit this core map.

import type { MessageTransport } from "./runtime";
import type {
  RuntimeCapabilityBinding,
  RuntimeCapabilityToken,
} from "./runtime-extensions";
import type { XcodeExecutionExtension } from "./xcode-execution";

/** Built-in capability keys owned by Interchange core. */
export interface RuntimeCapabilityMap {
  /** The bound agent's message transport. */
  "mail.transport": MessageTransport;

  /** @deprecated Product extensions should own typed capability tokens. */
  "xcode.execution.v1": XcodeExecutionExtension;
}

export type RuntimeCapabilityKey = keyof RuntimeCapabilityMap;

/** Host-provided capability registry. */
export interface RuntimeCapabilities {
  resolve<K extends RuntimeCapabilityKey>(key: K): RuntimeCapabilityMap[K];
  resolve<Value>(token: RuntimeCapabilityToken<Value>): Value;
}

/**
 * Build a resolver from core values plus independently typed extension
 * bindings. Both inputs are snapshotted and duplicate keys fail closed.
 */
export function createRuntimeCapabilities(
  values: Partial<RuntimeCapabilityMap>,
  extensionBindings: readonly RuntimeCapabilityBinding<unknown>[] = [],
): RuntimeCapabilities {
  const snapshot = new Map<string, unknown>(Object.entries(values));
  for (const binding of extensionBindings) {
    if (snapshot.has(binding.token.key)) {
      throw new Error(
        `Runtime capability "${binding.token.key}" was provided more than once`,
      );
    }
    snapshot.set(binding.token.key, binding.value);
  }

  return {
    resolve<Value>(
      keyOrToken: RuntimeCapabilityKey | RuntimeCapabilityToken<Value>,
    ): Value {
      const key = typeof keyOrToken === "string" ? keyOrToken : keyOrToken.key;
      if (!snapshot.has(key)) {
        throw new Error(
          `Runtime capability "${key}" was requested but not provided by the host`,
        );
      }
      const value = snapshot.get(key);
      if (value === undefined) {
        throw new Error(
          `Runtime capability "${key}" was provided as undefined; no current capability resolves to undefined`,
        );
      }
      // The only way to construct a typed extension entry is
      // bindRuntimeCapability(token, value). The registry erases heterogeneous
      // values in storage and restores the token's type at this single seam.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- typed token/binding pair is checked at construction
      return value as Value;
    },
  };
}
