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

## Sidecar host implementation

The sidecar now has an opt-in, enrolled host provider. Set
`SIDECAR_XCODE_EXTENSION_ENROLLMENT` to an absolute path containing the shape
in `docs/xcode-execution-enrollment.example.json`. If the variable is absent,
`xcode.execution.v1` is not supplied to the harness. If enrollment or child
identity validation fails, sidecar startup fails rather than falling back to a
shell or another transport.

The parent launches `bin/xcode-execution-child` with `process.execPath`, an
empty inherited environment, fixed stdin/stdout NDJSON pipes, and the one
operator-selected enrollment path. The parent verifies the child's enrolled
key in its ready frame and verifies every result and cancellation
acknowledgement before returning it through `XcodeExecutionExtension`. A child
crash rejects all pending calls; it cannot silently route them elsewhere.

The child owns:

1. tenant-scoped request, approval, and cancellation public-key enrollment;
2. durable nonce, cancellation-nonce, idempotency, and terminal-result state;
3. exact workspace/root/snapshot/source enrollment checks plus realpath escape
   protection for project and workspace containers;
4. deterministic direct-process plans with no shell field or environment map;
5. a content-addressed opaque artifact store with request/protocol caps,
   SHA-256 digests, deterministic manifest ordering, and omission accounting;
6. Ed25519-signed structured terminal results for success, failure, rejection,
   cancellation, and timeout paths.

The host publishes a standard `RuntimeCapabilities` value on the loaded-tool
environment. Tool packages may resolve only `xcode.execution.v1`; they must not
call `run-shell`, encode a command in mail, or introduce another generic
process API.

### Initial simulator verification allowlist

The fixed host policy admits only:

- `xcodebuild build`, `test`, `build-for-testing`, and
  `test-without-building` against an enrolled iOS, visionOS, or watchOS
  simulator UDID;
- `xcrun simctl boot`, `shutdown`, `install`, `launch`, `terminate`, and the
  fixed `simctl io <UDID> screenshot --type=png <host-output>` form;
- offline pinned package resolution and disabled code signing.

It rejects `archive`, every generic destination, workspace-configured signing,
unenrolled simulator IDs/platforms, container symlink escapes, and source or
snapshot drift. Export, upload, device destinations, executable paths, raw
argv, shell fragments, environment entries, arbitrary working directories,
and arbitrary `xcrun` subtools are not representable.

`operationDigest` is recomputed over the canonical operation. `intentDigest`
is recomputed over canonical `{ binding, operation, limits }`. Request and
approval signatures are then verified independently against their enrolled
keys before durable reservation or planning.

## Deliberate no-execution gate

Enrollment currently requires `"executionMode": "disabled"`. The production
child has no `XcodeCommandExecutor`, so an otherwise valid, allowlisted request
is planned and ends in a signed `policy_rejected` terminal without invoking
`xcodebuild`, `xcrun`, `simctl`, RipCat, or any other subprocess. Tests inject
an in-memory executor behind an explicit test-only gate to exercise artifact,
cancellation, timeout, and terminal-signing behavior; that seam is unreachable
from the child binary.

## Exact prerequisite for the first real RipCat simulator plan

The code prerequisite is a separately reviewed production
`XcodeCommandExecutor` inside `xcode-execution-child` that consumes only
`XcodeCommandPlan`, uses direct argv spawning (never a shell), supplies a fixed
minimal environment, captures no free-form output in the terminal contract,
packages only declared artifacts, and implements process-group
`SIGTERM` -> request grace -> `SIGKILL` cancellation/timeout. Only after that
adapter passes the existing process and conformance suite may enrollment gain
an execution-enabled mode.

The operational prerequisite is an immutable RipCat enrollment whose values
exactly match the approved request:

1. a clean, read-only RipCat checkout at the exact 40- or 64-hex revision;
2. its repository id, tree digest, workspace snapshot digest, absolute root,
   `workspaceId`, and `rootId` recorded in the enrollment;
3. the intended simulator UDID and `ios` platform recorded in that workspace;
4. tenant request/approval/cancellation public keys plus a 32-byte extension
   Ed25519 seed whose derived public key equals `extension.publicKeyHex`;
5. a request validity window long enough for the timeout plus cancellation
   grace, and an approval over canonical `{ binding, operation, limits }`.

Until both prerequisites are present, the first RipCat plan must remain
fail-closed in disabled mode. No real RipCat, Xcode, simulator, archive,
export, upload, or device operation is part of this implementation stage.
