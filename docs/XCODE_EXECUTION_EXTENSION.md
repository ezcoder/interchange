# Xcode execution extension contract

## Status

Contract version `1.0` is defined by
`@intx/types/xcode-execution`. It is a host-extension contract, not a
production executor. This repository does not invoke `xcodebuild`, `xcrun`,
`simctl`, Apple services, GitHub, or a source-control mutation through this
surface.

The canonical host capability key is `xcode.execution.v1`. Hosts explicitly
supply an `XcodeExecutionExtension`; absence fails at capability resolution.
There is no fallback to mail, the POSIX shell tool, a generic subprocess, or an
HTTP/provider request.

## Closed operation vocabulary

The contract permits these named operations:

- `xcodebuild`: `build`, `test`, `archive`, `build_for_testing`, or
  `test_without_building`;
- `xcrun simctl`: `boot`, `shutdown`, `install`, `launch`, `terminate`, or
  `screenshot`.

Each operation has a closed structured argument shape. Callers cannot supply
an executable path, argument vector, shell fragment, environment, working
directory, arbitrary `xcrun` subtool, package-resolution mode, simulator erase
or create command, upload command, URL, credential, or provider request. A
concrete extension owns the fixed mapping from the named operation to its
executable and argument template.

`xcodebuild` package resolution is fixed to `offline_pinned`. The source
binding requires a clean immutable tree. A workspace binding names an enrolled
root and snapshot digest rather than an arbitrary host path.

## Immutable approval and delivery binding

Every `XcodeExecutionRequest` binds:

- tenant and deployment;
- plan id, revision, and SHA-256 digest;
- repository id, exact 40- or 64-character revision, and tree digest;
- enrolled workspace id, root id, and snapshot digest;
- stage id, sequence, and digest;
- operation and operation digest;
- intent and request digests;
- one authenticated `StageApproval` for that exact binding and intent;
- correlation id, idempotency key, nonce, sequence, attempt, expiry, and
  cancellation id.

The schema rejects approval drift in any binding field and rejects requests
whose validity exceeds the approval window. The extension must independently
recompute digests and verify both request and approval authentication before it
reserves or launches work.

For `(tenantId, idempotencyKey)`, an implementation must reserve the first
validated request digest durably before launch. A replay with the same digest
returns the stored terminal result. A different digest returns a structured
`idempotency_conflict` rejection. `(keyId, nonce, sequence)` is single-use;
replay rejection occurs before any tool invocation.

## Cancellation, timeout, and artifacts

A request carries a timeout of 1 second through 30 minutes and at most 30
seconds of cancellation grace. `XcodeExecutionCancelRequest` is authenticated
and bound to the original request, correlation, cancellation id, nonce,
sequence, and a finite validity window. Its acknowledgement is authenticated,
but it is not terminal evidence. Every accepted request still ends in one
authenticated `XcodeExecutionResult`, including cancellation and timeout
paths.

Artifact ceilings are protocol-level, not advisory:

- at most 32 entries;
- at most 100 MiB per artifact;
- at most 100 MiB aggregate;
- request-selected limits may only be lower.

`ArtifactManifest` contains typed artifact kinds, opaque `artifact:`
references, MIME types, SHA-256 digests, byte counts, collection state, and an
omission count. It cannot contain local paths, URLs, raw bytes, stdout, stderr,
or device logs. Cross-message conformance checks enforce the request-selected
count, byte, and kind policy.

## Authenticated terminal result

`XcodeExecutionResult` contains exactly one structured terminal body and an
Ed25519 authentication envelope. The terminal body carries the complete
request correlation and immutable binding, operation digest, timestamps,
closed outcome/error codes, and bounded artifact manifest. It contains no
progress-only alternative and no free-form tool output.

Canonical JSON recursively sorts object keys, preserves array order, and uses
JSON encoding for primitive values. Digests use the lowercase
`sha256:<64 hex>` form. The enrolled extension key signs the ASCII digest
string; key material is never accepted from the message. `@intx/crypto-node`
exports digest and verification helpers, and the conformance corpus includes a
signed terminal result plus its test-only public key.

## Conformance corpus

Fixtures live in:

```text
packages/types/conformance/xcode-execution/v1/
```

`manifest.json` identifies valid and invalid vectors and their validators. The
negative vectors cover shell bypass, approval/source drift, artifact-cap
escalation, artifact correlation and byte-total drift, unsigned results, and
cancellation authentication drift. The cryptographic test verifies the signed
terminal fixture and rejects body or key-id tampering.

## Production wiring blocker and minimal extension

Interchange currently has the canonical type registry and optional harness
capability constructor, but the production sidecar does not have an enrolled
Xcode extension lifecycle. In particular it has no:

1. process-isolated Xcode extension launcher or supervision binding;
2. tenant-scoped extension public-key enrollment and rotation source;
3. durable nonce/idempotency reservation and terminal-result store;
4. enrolled workspace-root/snapshot resolver;
5. opaque artifact store implementing the manifest caps;
6. host policy that maps the closed operation union to fixed command
   templates.

Those are execution infrastructure, not fields that can be safely tunneled
through the existing POSIX or mail packages. The minimal future implementation
is a sidecar-owned `XcodeExecutionExtension` provider that supplies those six
bindings and is passed explicitly to `createHarnessRuntimeCapabilities`.
Tool-package or workflow integration may resolve only
`xcode.execution.v1`; it must not call `run-shell`, send a command through
mail, or introduce a second generic process API. Until that provider exists
and passes the conformance corpus, capability resolution remains unavailable
and Xcode execution is fail-closed.
