/**
 * Product-neutral metadata for a runtime extension. Core hosts use descriptors
 * for discovery and diagnostics; product contracts remain in their extension.
 */
export type RuntimeExtensionDescriptor = {
  readonly id: string;
  readonly version: string;
  readonly capabilities: readonly string[];
};

/**
 * A typed name for a host-provided capability. The value type is carried only
 * by TypeScript; the wire/runtime identity is the stable string key.
 */
export interface RuntimeCapabilityToken<Value> {
  readonly key: string;
  /** @internal Covariant marker; it has no runtime representation. */
  readonly __value?: Value;
}

/** Create a typed capability token owned by an extension contract. */
export function createRuntimeCapabilityToken<Value>(
  key: string,
): RuntimeCapabilityToken<Value> {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
    throw new Error(`Invalid runtime capability key "${key}"`);
  }
  return Object.freeze({ key });
}

/** A token and value paired at the host composition boundary. */
export interface RuntimeCapabilityBinding<Value> {
  readonly token: RuntimeCapabilityToken<Value>;
  readonly value: Value;
}

/** Pair a capability token with a value without losing its value type. */
export function bindRuntimeCapability<Value>(
  token: RuntimeCapabilityToken<Value>,
  value: Value,
): RuntimeCapabilityBinding<Value> {
  return Object.freeze({ token, value });
}

/** Minimal lifecycle shape for an independently composed runtime extension. */
export interface RuntimeExtension {
  readonly descriptor: RuntimeExtensionDescriptor;
  readonly capabilities: readonly RuntimeCapabilityBinding<unknown>[];
  close?(): Promise<void> | void;
}

/** Common structural seam for signed extension results. */
export interface AuthenticatedExtensionResult<Body, Authentication> {
  readonly result: Body;
  readonly authentication: Authentication;
}

/** Common structural seam for bounded, opaque extension artifacts. */
export interface RuntimeExtensionArtifact {
  readonly artifactId: string;
  readonly ref: string;
  readonly mediaType: string;
  readonly byteCount: number;
}

/** Common structural seam for durable, operator-owned extension enrollment. */
export interface RuntimeExtensionEnrollment<Mode extends string = string> {
  readonly kind: string;
  readonly executionMode: Mode;
  readonly storageDir: string;
}

/**
 * Product contracts provide cross-message checks without teaching core about
 * their request/result schemas or authentication rules.
 */
export interface RuntimeExtensionConformance<Request, Result> {
  getResultIssues(request: Request, result: Result): readonly string[];
}
