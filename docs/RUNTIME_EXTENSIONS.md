# Runtime extensions

Interchange core exposes a deliberately small runtime-extension substrate. It
provides composition mechanics, not product contracts or product policy.

## Core surface

`@intx/types/runtime-extensions` exports:

- `RuntimeExtensionDescriptor` for stable extension identity, version, and
  advertised capability keys;
- `RuntimeCapabilityToken<Value>` and `createRuntimeCapabilityToken` for
  extension-owned typed capability identities;
- `RuntimeCapabilityBinding<Value>` and `bindRuntimeCapability` for pairing a
  token with its host implementation at the composition boundary;
- `RuntimeExtension` for descriptor, capabilities, and optional close
  lifecycle;
- structural authenticated-result, artifact, enrollment, and cross-message
  conformance interfaces.

`@intx/types/runtime-capabilities` stores heterogeneous bindings and restores a
value's static type when a consumer resolves the extension-owned token. Missing
and duplicate capabilities fail closed. `@intx/harness` accepts product-neutral
bindings through `createHarnessRuntimeCapabilities({ extensions })`.

## Dependency direction

Extensions may depend on generic Interchange packages. Generic packages and the
default applications must not import an extension package or encode one of its
contract names, environment variables, enrollment shapes, command policy, or
artifact vocabulary.

The default hub and sidecar are therefore not an extension catalog. An
alternate host chooses extensions explicitly, constructs them, passes their
bindings to the harness registry, and owns their lifecycle. No extension is
auto-discovered from an environment variable by the default applications.

## Adding an extension

1. Create a workspace below `extensions/`.
2. Define the product contract, validators, authentication, conformance hooks,
   and typed capability token inside that workspace.
3. Export a `RuntimeExtensionDescriptor` and a factory returning a
   `RuntimeExtension` (or a structural subtype).
4. Keep host adapters, enrollment tools, product policy, fixtures, tests, and
   operational documentation inside the same boundary.
5. Compose the returned bindings only in an explicit alternate host.
6. Add conformance vectors and keep the repository boundary tests green.

`examples/runtime-extension-echo` is the minimal non-product reference. It
proves a new typed capability can be defined and resolved without editing the
core capability map.

## Mechanical gates

`bin/extension-boundaries.test.ts` enforces:

- product-term purity in core packages, default applications, and core docs;
- no dependency from core or default hosts into a product extension;
- no product-named modules or enrollment surface in default hosts;
- line budgets on the generic substrate and harness adapter;
- physical ownership of each extension's contract, host, policy, docs, and
  conformance corpus.

These checks are intentionally simple and reviewable. They make architectural
drift fail in the normal test suite instead of relying on convention alone.
