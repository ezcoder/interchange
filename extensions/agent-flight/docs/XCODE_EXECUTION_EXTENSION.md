# Xcode execution extension contract

## Status

Contract version `1.0` is defined and implemented entirely by
`@intx/agent-flight-extension` under `extensions/agent-flight/`. Enrollment
remains disabled by default and requires a separate durable host-enrollment
action before simulator-only execution can start. The default Interchange hub
and sidecar do not import, configure, or launch this product extension. No
`xcodebuild`, `xcrun`, `simctl`, or RipCat invocation was performed while
implementing this containment migration.

The canonical host capability key remains `xcode.execution.v1`. An alternate
host explicitly composes the extension's typed capability binding through the
generic Interchange registry. Absence fails at capability resolution. There is
no fallback to mail, the POSIX shell tool, a generic subprocess, or an
HTTP/provider request.

## AgentFlight branch-plan boundary and integration provenance

AgentFlight-governed workflow branches use
`agentflight-r<release>-<work-name>-<YYYYMMDD>-<short-run-id>`. AgentFlight must
generate and validate that name before a future Xcode execution request reaches
this extension. A manual `integration/...` default is not valid governed input.

This Interchange contract intentionally has no branch-name field and does not
create, check out, rename, or push a branch. Source authority is the immutable
repository id, full revision, tree digest, enrolled workspace id, and snapshot
digest described below. This prevents a mutable branch label from replacing the
approved source binding.

The 2026-08-26 local integration target was verified at exact commit
`7f3fdba7870862f404fdb351db2f7bb794053eda`, ten Xcode execution commits above
local `origin/main` commit `2c43b57562129997f6688a8decac1f7f53f53800`.
The original governed integration branch was
`agentflight-r1-interchange-xcode-execution-20260826-3d68509e`. The containment
migration is on
`agentflight-r2-interchange-extension-containment-20260826-614a4da0`. The
separate source branch `feature/xcode-execution-contract` remains unchanged.
No branch was pushed as part of either local integration record.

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
string; key material is never accepted from the message. The extension owns
its canonicalization, digest, and verification helpers while reusing only the
generic Ed25519 primitives from `@intx/crypto-node`. The conformance corpus
includes a signed terminal result plus its test-only public key.

## Conformance corpus

Fixtures live in:

```text
extensions/agent-flight/conformance/xcode-execution/v1/
```

`manifest.json` identifies valid and invalid vectors and their validators. The
negative vectors cover shell bypass, approval/source drift, artifact-cap
escalation, artifact correlation and byte-total drift, unsigned results, and
cancellation authentication drift. The cryptographic test verifies the signed
terminal fixture and rejects body or key-id tampering.

## Extension-owned host implementation

`createProcessIsolatedXcodeExecutionExtension` is exported from
`@intx/agent-flight-extension/host`. It accepts an absolute enrollment path
using the shape in `extensions/agent-flight/docs/xcode-execution-enrollment.example.json`.
The returned runtime extension exposes its product descriptor, typed
capability bindings, compatibility `.extension` handle, and `close()` method.
An alternate host passes `host.capabilities` through the generic harness
registry seam. The default `apps/hub` and `apps/sidecar` never import this
package.

The parent launches the extension-owned `bin/xcode-execution-child` with
`process.execPath`, an empty inherited environment, fixed stdin/stdout NDJSON
pipes, and the one operator-selected enrollment path. It verifies the child's
enrolled key in its ready frame and verifies every result and cancellation
acknowledgement before returning it through `XcodeExecutionExtension`. A child
crash rejects all pending calls; it cannot silently route them elsewhere.

The child owns:

1. tenant-scoped request, approval, and cancellation public-key enrollment;
2. durable nonce, cancellation-nonce, idempotency, and terminal-result state;
3. exact workspace/root/snapshot/source enrollment checks plus realpath escape
   protection for project and workspace containers;
4. deterministic direct-process plans with no shell field or environment map;
5. a production executor that accepts only plans issued by that closed planner,
   directly spawns a new process group, and applies timeout/cancellation as
   `SIGTERM` -> request grace -> `SIGKILL`;
6. a content-addressed opaque artifact store with request/protocol caps,
   SHA-256 digests, deterministic manifest ordering, and omission accounting;
7. Ed25519-signed structured terminal results for success, failure, rejection,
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

## Production executor boundary

`XcodeCommandExecutor` has no production configuration seam for an executable,
argv, environment, cwd, or shell. It accepts only object-identity-sealed plans
issued by `createXcodeCommandPlan`; fabricated plans fail before spawn. The
adapter uses Node's direct `spawn` with `shell: false`, ignored stdio, and
`detached: true`. The only executable values the plan type and planner can
produce are `/usr/bin/xcodebuild` and `/usr/bin/xcrun`.

The child does not inherit the sidecar environment. Each tool subprocess gets
only this fixed environment:

```text
PATH=/usr/bin:/bin:/usr/sbin:/sbin
HOME=<storageDir>/executor-runtime/home
CFFIXED_USER_HOME=<storageDir>/executor-runtime/home
TMPDIR=<storageDir>/executor-runtime/tmp/
USER=interchange-xcode
LOGNAME=interchange-xcode
LANG=C.UTF-8
LC_ALL=C.UTF-8
```

The executor discards stdout and stderr. It packages only paths declared by the
closed plan; absent declared artifacts are omitted, regular files are read
directly, and directory bundles are encoded as deterministic normalized POSIX
tar bytes before entering the content-addressed artifact store. It never scans
the workspace for undeclared outputs. Immediately before every spawn it also
re-hashes the sealed plan's snapshot manifest, tracked file set, content,
symlinks, executable bits, and read-only permissions to close the startup-to-
execution drift window.

Every spawn starts a new process group. Timeout and authenticated cancellation
abort the executor, which signals the negative process-group id with `SIGTERM`,
waits exactly the request's bounded `cancellationGraceMs`, sends `SIGKILL` if
the group is still alive, and waits for process settlement before the core
emits its authenticated terminal result.

## Disabled-by-default production gate

The example and normal enrollment mode remain `"executionMode": "disabled"`.
In that mode the child does not construct the production executor. A valid,
allowlisted request therefore ends in a signed `policy_rejected` terminal.

Changing the JSON to `"simulator_only"` is necessary but not sufficient. The
operator must also run the host enrollment command. It validates the immutable
snapshot manifests and fixed executables, then writes a mode-`0600` state file
at `<storageDir>/host/host-enrollment.json`. That state binds `hostId`, the
fixed `apple_simulator_only_v1` policy, and the digest of the complete
enrollment JSON. The child verifies it before sending its ready frame. Any
enrollment edit invalidates the state and startup fails closed until an
operator enrolls the revised configuration again.

## Exact RipCat snapshot and host enrollment procedure

These commands prepare enrollment state only. They do **not** invoke
`xcodebuild`, `xcrun`, `simctl`, or RipCat. Use absolute paths throughout:

```bash
export RIPCAT_SOURCE=/absolute/path/to/clean/ripcat-checkout
export XCODE_ENROLLMENT_DIR=/absolute/operator-owned/xcode-enrollment
export XCODE_SNAPSHOTS_DIR=/absolute/operator-owned/xcode-snapshots
export XCODE_STATE_DIR=/absolute/sidecar-data/xcode-extension
export XCODE_ENROLLMENT=$XCODE_ENROLLMENT_DIR/ripcat-xcode-enrollment.json
export RIPCAT_WORKSPACE=$XCODE_ENROLLMENT_DIR/ripcat-workspace.json
export XCODE_EXTENSION_KEY=$XCODE_ENROLLMENT_DIR/xcode-extension.ed25519
export RIPCAT_SIMULATOR_ID=THE_ALREADY_CHOSEN_SIMULATOR_UDID

mkdir -p "$XCODE_ENROLLMENT_DIR" "$XCODE_SNAPSHOTS_DIR" "$XCODE_STATE_DIR"
chmod 700 "$XCODE_ENROLLMENT_DIR" "$XCODE_SNAPSHOTS_DIR" "$XCODE_STATE_DIR"

extensions/agent-flight/bin/xcode-enroll key \
  --private-key "$XCODE_EXTENSION_KEY" \
  --key-id xcode_extension_ripcat_01

extensions/agent-flight/bin/xcode-enroll workspace \
  --source "$RIPCAT_SOURCE" \
  --snapshots-dir "$XCODE_SNAPSHOTS_DIR" \
  --workspace-id workspace_ripcat_snapshot_01 \
  --root-id root_ripcat_snapshot_01 \
  --repository-id repo_ripcat \
  --platform ios \
  --simulator-id "$RIPCAT_SIMULATOR_ID" \
  --output "$RIPCAT_WORKSPACE"
```

The workspace command requires a clean Git worktree, reads the full HEAD with
fixed direct `/usr/bin/git` invocations, rejects submodules and escaping
symlinks, copies only tracked files, computes the source-tree and snapshot
digests, writes `.interchange-xcode-snapshot.json`, and removes write bits from
the snapshot. It does not discover or boot a simulator; the operator supplies
the already reviewed UDID.

Create `$XCODE_ENROLLMENT` from
`extensions/agent-flight/docs/xcode-execution-enrollment.example.json` with
mode `0600`. Copy the exact `extension` object printed by the key command and
the exact workspace object in
`$RIPCAT_WORKSPACE`. Set `storageDir` to `$XCODE_STATE_DIR`; set a stable local
`host.hostId`; and install the tenant's request, approval, and cancellation
public keys. Keep this value initially:

```json
"executionMode": "disabled"
```

Verify the prepared snapshot:

```bash
chmod 600 "$XCODE_ENROLLMENT"
extensions/agent-flight/bin/xcode-enroll verify --enrollment "$XCODE_ENROLLMENT"
```

An alternate host may now instantiate the process-isolated extension and pass
`host.capabilities` to `createHarnessRuntimeCapabilities({ transport,
extensions: host.capabilities })`. In disabled mode, a valid allowlisted request
ends in a signed `policy_rejected` terminal and no command runs. The default
sidecar deliberately has no enrollment variable or extension import.

Only after the snapshot values, simulator UDID, tenant keys, and first RipCat
request/approval have been reviewed, change the one field to:

```json
"executionMode": "simulator_only"
```

Then explicitly bind and verify the production host state:

```bash
extensions/agent-flight/bin/xcode-enroll host --enrollment "$XCODE_ENROLLMENT"
extensions/agent-flight/bin/xcode-enroll verify --enrollment "$XCODE_ENROLLMENT"
```

An AgentFlight-owned host must be restarted against that enrollment before it
can expose the typed capability binding. These commands still do not submit an
execution request. The first
RipCat simulator-only package must resolve `xcode.execution.v1` and submit the
separately authenticated request whose source, snapshot, stage, operation,
limits, approval, and delivery fields exactly match this enrollment. No real
RipCat or Apple tool invocation was performed while implementing or testing
this stage.

## Containment migration and compatibility

The wire contract is unchanged at version `1.0`: capability key, schemas,
digests, authentication, artifact policy, reservation semantics, closed command
plans, process isolation, and conformance vectors are byte-compatible with the
pre-containment implementation. Existing enrollment JSON remains valid.

Source imports and launch ownership changed intentionally:

- `@intx/types/xcode-execution` moved to
  `@intx/agent-flight-extension/xcode-execution`;
- Xcode-specific crypto helpers moved from `@intx/crypto-node` to
  `@intx/agent-flight-extension`;
- sidecar-local host, planner, executor, enrollment, and artifact modules moved
  into `extensions/agent-flight/src/`;
- sidecar-local enrollment binaries moved to `extensions/agent-flight/bin/`;
- default `apps/hub` and `apps/sidecar` no longer recognize an Xcode enrollment
  environment variable or auto-launch the extension.

Consumers that previously passed `xcodeExecution` to the harness now pass the
typed bindings returned by the extension host through the generic `extensions`
option. The returned host retains `.extension` for source-level adapter
compatibility, but new code should resolve `XCODE_EXECUTION_CAPABILITY` from the
generic registry. This is a composition migration, not a wire-protocol
revision.
