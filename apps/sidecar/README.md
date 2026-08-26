# @intx/sidecar-app

The canonical host process for hub-orchestrated agents. Turns a
single Bun process into a fleet of agent runtimes driven by the
hub.

`src/index.ts` resolves the tarball cache configuration, sweeps any
orphaned staging directories left by a crashed apply, then starts a
`@intx/hub-agent` sidecar orchestrator. The orchestrator is wired
with an in-memory mail transport (`@intx/mail-memory`), the Node
crypto provider (`@intx/crypto-node`), and the default server
harness builder from `src/default-harness.ts`, which composes the
POSIX, LSP, and mail tool sets with isomorphic-git context storage.

Run it under Bun. Startup requires `SIDECAR_DATA_DIR`, `HUB_WS_URL`,
`SIDECAR_ID`, and `SIDECAR_TOKEN`. Optional `SIDECAR_CACHE_DIR`
relocates the tarball cache (defaults to a subdirectory of the data
dir), and the cache and registry size caps are read through
`src/config.ts`.

`SIDECAR_XCODE_EXTENSION_ENROLLMENT` optionally names an absolute
`xcode.execution.v1` enrollment file. The sidecar then launches the
process-isolated `xcode-execution-child`, verifies its enrolled Ed25519
identity, and supplies the extension through the harness capability registry.
Enrollment defaults to `disabled`, which never constructs the production
executor. Simulator-only execution additionally requires a read-only snapshot
manifest and configuration-bound host state created by
`bin/xcode-enroll`; changing the JSON mode alone fails startup. The executor
uses fixed-environment direct process-group spawning with no shell or generic
argv surface. See `docs/XCODE_EXECUTION_EXTENSION.md` for the exact enrollment
and startup procedure.
