import { type } from "arktype";
import {
  createRuntimeCapabilityToken,
  type AuthenticatedExtensionResult,
  type RuntimeExtensionArtifact,
  type RuntimeExtensionConformance,
  type RuntimeExtensionDescriptor,
} from "@intx/types/runtime-extensions";

/** Immutable wire version for the first Xcode execution extension contract. */
export const XCODE_EXECUTION_CONTRACT_VERSION = "1.0" as const;

/** Canonical runtime-capability key used to resolve an Xcode executor. */
export const XCODE_EXECUTION_CAPABILITY_KEY = "xcode.execution.v1" as const;

/** Product-owned token used with Interchange's generic capability registry. */
export const XCODE_EXECUTION_CAPABILITY =
  createRuntimeCapabilityToken<XcodeExecutionExtension>(
    XCODE_EXECUTION_CAPABILITY_KEY,
  );

/** Product-owned descriptor discoverable without teaching core about Xcode. */
export const AGENT_FLIGHT_XCODE_EXTENSION_DESCRIPTOR: RuntimeExtensionDescriptor =
  Object.freeze({
    id: "agent-flight.xcode-execution",
    version: XCODE_EXECUTION_CONTRACT_VERSION,
    capabilities: Object.freeze([XCODE_EXECUTION_CAPABILITY_KEY]),
  });

/** Protocol ceilings. A request may choose lower limits but never higher ones. */
export const XCODE_EXECUTION_MAX_TIMEOUT_MS = 30 * 60 * 1000;
export const XCODE_EXECUTION_MAX_CANCELLATION_GRACE_MS = 30 * 1000;
export const XCODE_EXECUTION_MAX_ARTIFACTS = 32;
export const XCODE_EXECUTION_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
export const XCODE_EXECUTION_MAX_TOTAL_ARTIFACT_BYTES = 100 * 1024 * 1024;

const Identifier = type(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const SHA256Digest = type(/^sha256:[0-9a-f]{64}$/);
const GitRevision = type(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const UTCTimestamp = type(
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/,
);
const Ed25519Signature = type(/^[0-9a-f]{128}$/);
const BoundedName = type(/^[A-Za-z0-9][A-Za-z0-9 ._+@()-]{0,127}$/);
const BundleIdentifier = type(
  /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/,
);
const RelativeContainerPath = type(
  /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)[A-Za-z0-9 ._+@()/-]{1,512}$/,
).narrow((path, ctx) => {
  if ([...path].some((character) => character.charCodeAt(0) < 32)) {
    return ctx.mustBe("a relative path without control characters");
  }
  return true;
});
const ArtifactReference = type(/^artifact:[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/);

/**
 * Authentication metadata for a contract body. `payloadDigest` is the
 * SHA-256 digest of the canonical body with this authentication object
 * omitted. Request digests additionally omit the self-referential
 * `requestDigest` field. Canonical JSON recursively sorts object keys,
 * preserves array order, and uses JSON encoding for primitive values. The
 * Ed25519 signature is made over the ASCII digest string; callers resolve
 * `keyId` from their enrolled trust store rather than accepting key material
 * from the message itself.
 */
export const XcodeExecutionAuthentication = type({
  "+": "reject",
  algorithm: "'ed25519'",
  keyId: Identifier,
  payloadDigest: SHA256Digest,
  signature: Ed25519Signature,
});
export type XcodeExecutionAuthentication =
  typeof XcodeExecutionAuthentication.infer;

/** Exact plan, source tree, workspace snapshot, and stage being executed. */
export const XcodeExecutionBinding = type({
  "+": "reject",
  tenantId: Identifier,
  deploymentId: Identifier,
  plan: type({
    "+": "reject",
    id: Identifier,
    revision: "number.integer >= 1",
    digest: SHA256Digest,
  }),
  source: type({
    "+": "reject",
    repositoryId: Identifier,
    revision: GitRevision,
    treeDigest: SHA256Digest,
    cleanTreeRequired: "true",
  }),
  workspace: type({
    "+": "reject",
    id: Identifier,
    rootId: Identifier,
    snapshotDigest: SHA256Digest,
    readOnlySource: "true",
  }),
  stage: type({
    "+": "reject",
    id: Identifier,
    sequence: "number.integer >= 0",
    digest: SHA256Digest,
  }),
});
export type XcodeExecutionBinding = typeof XcodeExecutionBinding.infer;

/**
 * A single-stage approval. It cannot authorize a later plan revision, source
 * revision, workspace snapshot, or stage because every immutable binding is
 * repeated and checked by `XcodeExecutionRequest`.
 */
export const StageApproval = type({
  "+": "reject",
  kind: "'xcode.stage-approval'",
  contractVersion: `'${XCODE_EXECUTION_CONTRACT_VERSION}'`,
  approvalId: Identifier,
  status: "'approved'",
  scope: "'single_stage'",
  approvedByPrincipalId: Identifier,
  approvedAt: UTCTimestamp,
  expiresAt: UTCTimestamp,
  approvedIntentDigest: SHA256Digest,
  binding: XcodeExecutionBinding,
  authentication: XcodeExecutionAuthentication,
}).narrow((approval, ctx) => {
  if (Date.parse(approval.approvedAt) >= Date.parse(approval.expiresAt)) {
    return ctx.mustBe("an approval whose expiresAt is after approvedAt");
  }
  return true;
});
export type StageApproval = typeof StageApproval.infer;

const XcodeContainer = type({
  "+": "reject",
  kind: "'workspace' | 'project'",
  relativePath: RelativeContainerPath,
});

const XcodeDestination = type(
  type({
    "+": "reject",
    kind: "'generic'",
    platform: "'macos' | 'ios' | 'visionos' | 'watchos'",
  }),
  "|",
  type({
    "+": "reject",
    kind: "'simulator'",
    platform: "'ios' | 'visionos' | 'watchos'",
    simulatorId: Identifier,
  }),
);

const XcodebuildOperation = type({
  "+": "reject",
  tool: "'xcodebuild'",
  action:
    "'build' | 'test' | 'archive' | 'build_for_testing' | 'test_without_building'",
  container: XcodeContainer,
  scheme: BoundedName,
  configuration: "'Debug' | 'Release'",
  destination: XcodeDestination,
  packageResolution: "'offline_pinned'",
  codeSigning: "'disabled' | 'workspace_configured'",
});

const SimctlBootOperation = type({
  "+": "reject",
  tool: "'xcrun'",
  subtool: "'simctl'",
  action: "'boot' | 'shutdown'",
  simulatorId: Identifier,
});

const SimctlInstallOperation = type({
  "+": "reject",
  tool: "'xcrun'",
  subtool: "'simctl'",
  action: "'install'",
  simulatorId: Identifier,
  appArtifactRef: ArtifactReference,
});

const SimctlLaunchOperation = type({
  "+": "reject",
  tool: "'xcrun'",
  subtool: "'simctl'",
  action: "'launch' | 'terminate'",
  simulatorId: Identifier,
  bundleIdentifier: BundleIdentifier,
});

const SimctlScreenshotOperation = type({
  "+": "reject",
  tool: "'xcrun'",
  subtool: "'simctl'",
  action: "'screenshot'",
  simulatorId: Identifier,
  outputArtifactId: Identifier,
  format: "'png'",
});

/**
 * Closed command vocabulary. There is deliberately no executable path,
 * argv, shell fragment, environment map, working-directory path, arbitrary
 * xcrun subtool, or provider request. Hosts map these named values to their
 * own fixed executable and argument templates.
 */
export const XcodeExecutionOperation = XcodebuildOperation.or(
  SimctlBootOperation,
)
  .or(SimctlInstallOperation)
  .or(SimctlLaunchOperation)
  .or(SimctlScreenshotOperation);
export type XcodeExecutionOperation = typeof XcodeExecutionOperation.infer;

export const XcodeArtifactKind = type.enumerated(
  "xcresult",
  "xcarchive",
  "app_bundle",
  "test_report",
  "screenshot",
  "diagnostics_summary",
);
export type XcodeArtifactKind = typeof XcodeArtifactKind.infer;

const XcodeArtifactPolicy = type({
  "+": "reject",
  maxCount: `0 <= number.integer <= ${XCODE_EXECUTION_MAX_ARTIFACTS}`,
  maxArtifactBytes: `0 <= number.integer <= ${XCODE_EXECUTION_MAX_ARTIFACT_BYTES}`,
  maxTotalBytes: `0 <= number.integer <= ${XCODE_EXECUTION_MAX_TOTAL_ARTIFACT_BYTES}`,
  allowedKinds: XcodeArtifactKind.array(),
}).narrow((policy, ctx) => {
  if (new Set(policy.allowedKinds).size !== policy.allowedKinds.length) {
    return ctx.mustBe("an artifact policy with no duplicate allowedKinds");
  }
  if (policy.maxArtifactBytes > policy.maxTotalBytes) {
    return ctx.mustBe(
      "an artifact policy whose maxArtifactBytes does not exceed maxTotalBytes",
    );
  }
  return true;
});

/** Correlation, deduplication, replay, deadline, and cancellation identity. */
export const XcodeExecutionDelivery = type({
  "+": "reject",
  correlationId: Identifier,
  idempotencyKey: Identifier,
  nonce: type(/^[0-9a-f]{32,64}$/),
  sequence: "number.integer >= 0",
  attempt: "1 <= number.integer <= 16",
  issuedAt: UTCTimestamp,
  expiresAt: UTCTimestamp,
  cancellationId: Identifier,
});
export type XcodeExecutionDelivery = typeof XcodeExecutionDelivery.infer;

export const XcodeExecutionLimits = type({
  "+": "reject",
  timeoutMs: `1000 <= number.integer <= ${XCODE_EXECUTION_MAX_TIMEOUT_MS}`,
  cancellationGraceMs: `0 <= number.integer <= ${XCODE_EXECUTION_MAX_CANCELLATION_GRACE_MS}`,
  artifacts: XcodeArtifactPolicy,
});
export type XcodeExecutionLimits = typeof XcodeExecutionLimits.infer;

/**
 * Authenticated, approved request for exactly one closed Xcode operation.
 * `intentDigest` binds the operation, immutable binding, and limits approved
 * by the operator. `requestDigest` binds the complete request body excluding
 * the top-level authentication object.
 */
export const XcodeExecutionRequest = type({
  "+": "reject",
  kind: "'xcode.execution-request'",
  contractVersion: `'${XCODE_EXECUTION_CONTRACT_VERSION}'`,
  requestId: Identifier,
  requestDigest: SHA256Digest,
  intentDigest: SHA256Digest,
  operationDigest: SHA256Digest,
  binding: XcodeExecutionBinding,
  delivery: XcodeExecutionDelivery,
  operation: XcodeExecutionOperation,
  limits: XcodeExecutionLimits,
  approval: StageApproval,
  authentication: XcodeExecutionAuthentication,
}).narrow((request, ctx) => {
  if (request.authentication.payloadDigest !== request.requestDigest) {
    return ctx.mustBe(
      "a request whose authentication payloadDigest equals requestDigest",
    );
  }
  if (request.approval.approvedIntentDigest !== request.intentDigest) {
    return ctx.mustBe("a request whose approval covers intentDigest");
  }
  if (!sameBinding(request.binding, request.approval.binding)) {
    return ctx.mustBe(
      "a request whose approval carries the identical immutable binding",
    );
  }

  const issuedAt = Date.parse(request.delivery.issuedAt);
  const expiresAt = Date.parse(request.delivery.expiresAt);
  const approvedAt = Date.parse(request.approval.approvedAt);
  const approvalExpiresAt = Date.parse(request.approval.expiresAt);
  if (issuedAt < approvedAt || expiresAt <= issuedAt) {
    return ctx.mustBe(
      "a request issued after approval with expiresAt after issuedAt",
    );
  }
  if (expiresAt > approvalExpiresAt) {
    return ctx.mustBe("a request that expires no later than its approval");
  }
  return true;
});
export type XcodeExecutionRequest = typeof XcodeExecutionRequest.infer;

export const XcodeArtifact = type({
  "+": "reject",
  artifactId: Identifier,
  kind: XcodeArtifactKind,
  ref: ArtifactReference,
  mediaType:
    "'application/vnd.apple.xcresult' | 'application/vnd.apple.xcarchive' | 'application/vnd.apple.app-bundle' | 'application/json' | 'image/png' | 'text/plain'",
  sha256: SHA256Digest,
  byteCount: `0 <= number.integer <= ${XCODE_EXECUTION_MAX_ARTIFACT_BYTES}`,
});
export type XcodeArtifact = typeof XcodeArtifact.infer &
  RuntimeExtensionArtifact;

/** Bounded, digest-addressed artifacts only; never raw output, paths, or URLs. */
export const ArtifactManifest = type({
  "+": "reject",
  kind: "'xcode.artifact-manifest'",
  contractVersion: `'${XCODE_EXECUTION_CONTRACT_VERSION}'`,
  requestId: Identifier,
  correlationId: Identifier,
  stageId: Identifier,
  manifestDigest: SHA256Digest,
  collectionState: "'complete' | 'partial' | 'discarded'",
  totalByteCount: `0 <= number.integer <= ${XCODE_EXECUTION_MAX_TOTAL_ARTIFACT_BYTES}`,
  omittedCount: "number.integer >= 0",
  artifacts: XcodeArtifact.array(),
}).narrow((manifest, ctx) => {
  if (manifest.artifacts.length > XCODE_EXECUTION_MAX_ARTIFACTS) {
    return ctx.mustBe(
      `an artifact manifest with at most ${String(XCODE_EXECUTION_MAX_ARTIFACTS)} entries`,
    );
  }
  const ids = new Set<string>();
  const refs = new Set<string>();
  let total = 0;
  for (const artifact of manifest.artifacts) {
    if (ids.has(artifact.artifactId) || refs.has(artifact.ref)) {
      return ctx.mustBe(
        "an artifact manifest with unique artifact ids and refs",
      );
    }
    ids.add(artifact.artifactId);
    refs.add(artifact.ref);
    total += artifact.byteCount;
  }
  if (total !== manifest.totalByteCount) {
    return ctx.mustBe(
      "an artifact manifest whose totalByteCount equals the artifact byte sum",
    );
  }
  if (manifest.collectionState === "complete" && manifest.omittedCount !== 0) {
    return ctx.mustBe(
      "a complete artifact manifest whose omittedCount is zero",
    );
  }
  return true;
});
export type ArtifactManifest = typeof ArtifactManifest.infer;

const XcodeExecutionOutcome = type(
  type({
    "+": "reject",
    status: "'succeeded'",
    exitCode: "0",
  }),
  "|",
  type({
    "+": "reject",
    status: "'failed'",
    exitCode: "1 <= number.integer <= 255",
    errorCode: "'tool_failed' | 'artifact_limit_exceeded' | 'internal_error'",
  }),
)
  .or(
    type({
      "+": "reject",
      status: "'cancelled'",
      exitCode: "(0 <= number.integer <= 255) | null",
      errorCode: "'cancelled'",
    }),
  )
  .or(
    type({
      "+": "reject",
      status: "'timed_out'",
      exitCode: "(0 <= number.integer <= 255) | null",
      errorCode: "'timeout'",
    }),
  )
  .or(
    type({
      "+": "reject",
      status: "'rejected'",
      exitCode: "null",
      errorCode:
        "'policy_rejected' | 'binding_mismatch' | 'approval_invalid' | 'replay_rejected' | 'idempotency_conflict'",
    }),
  );

/** Structured terminal body. It contains no stdout, stderr, or free text. */
export const XcodeExecutionTerminalResult = type({
  "+": "reject",
  terminal: "true",
  requestId: Identifier,
  requestDigest: SHA256Digest,
  correlationId: Identifier,
  idempotencyKey: Identifier,
  nonce: type(/^[0-9a-f]{32,64}$/),
  sequence: "number.integer >= 0",
  cancellationId: Identifier,
  binding: XcodeExecutionBinding,
  operationDigest: SHA256Digest,
  startedAt: UTCTimestamp,
  completedAt: UTCTimestamp,
  outcome: XcodeExecutionOutcome,
  artifacts: ArtifactManifest,
}).narrow((result, ctx) => {
  if (Date.parse(result.completedAt) < Date.parse(result.startedAt)) {
    return ctx.mustBe(
      "a terminal result whose completedAt is not before startedAt",
    );
  }
  if (
    result.artifacts.requestId !== result.requestId ||
    result.artifacts.correlationId !== result.correlationId ||
    result.artifacts.stageId !== result.binding.stage.id
  ) {
    return ctx.mustBe(
      "a terminal result whose artifact manifest has identical request, correlation, and stage ids",
    );
  }
  return true;
});
export type XcodeExecutionTerminalResult =
  typeof XcodeExecutionTerminalResult.infer;

/**
 * Authenticated terminal result. The signature covers the canonical terminal
 * body digest; an unsigned or progress-only value cannot satisfy this shape.
 */
export const XcodeExecutionResult = type({
  "+": "reject",
  kind: "'xcode.execution-result'",
  contractVersion: `'${XCODE_EXECUTION_CONTRACT_VERSION}'`,
  terminalDigest: SHA256Digest,
  result: XcodeExecutionTerminalResult,
  authentication: XcodeExecutionAuthentication,
}).narrow((result, ctx) => {
  if (result.authentication.payloadDigest !== result.terminalDigest) {
    return ctx.mustBe(
      "a result whose authentication payloadDigest equals terminalDigest",
    );
  }
  return true;
});
export type XcodeExecutionResult = typeof XcodeExecutionResult.infer &
  AuthenticatedExtensionResult<
    XcodeExecutionTerminalResult,
    XcodeExecutionAuthentication
  >;

/** Authenticated cancellation request bound to one original request. */
export const XcodeExecutionCancelRequest = type({
  "+": "reject",
  kind: "'xcode.execution-cancel-request'",
  contractVersion: `'${XCODE_EXECUTION_CONTRACT_VERSION}'`,
  cancelRequestId: Identifier,
  cancelDigest: SHA256Digest,
  requestId: Identifier,
  requestDigest: SHA256Digest,
  correlationId: Identifier,
  cancellationId: Identifier,
  nonce: type(/^[0-9a-f]{32,64}$/),
  sequence: "number.integer >= 0",
  issuedAt: UTCTimestamp,
  expiresAt: UTCTimestamp,
  authentication: XcodeExecutionAuthentication,
}).narrow((request, ctx) => {
  if (request.authentication.payloadDigest !== request.cancelDigest) {
    return ctx.mustBe(
      "a cancellation request whose authentication payloadDigest equals cancelDigest",
    );
  }
  if (Date.parse(request.expiresAt) <= Date.parse(request.issuedAt)) {
    return ctx.mustBe(
      "a cancellation request whose expiresAt is after issuedAt",
    );
  }
  return true;
});
export type XcodeExecutionCancelRequest =
  typeof XcodeExecutionCancelRequest.infer;

/** Authenticated acknowledgement; the terminal result remains authoritative. */
export const XcodeExecutionCancelAcknowledgement = type({
  "+": "reject",
  kind: "'xcode.execution-cancel-acknowledgement'",
  contractVersion: `'${XCODE_EXECUTION_CONTRACT_VERSION}'`,
  cancelRequestId: Identifier,
  requestId: Identifier,
  correlationId: Identifier,
  cancellationId: Identifier,
  status: "'accepted' | 'already_terminal' | 'not_found' | 'rejected'",
  acknowledgedAt: UTCTimestamp,
  acknowledgementDigest: SHA256Digest,
  authentication: XcodeExecutionAuthentication,
}).narrow((acknowledgement, ctx) => {
  if (
    acknowledgement.authentication.payloadDigest !==
    acknowledgement.acknowledgementDigest
  ) {
    return ctx.mustBe(
      "a cancellation acknowledgement whose authentication payloadDigest equals acknowledgementDigest",
    );
  }
  return true;
});
export type XcodeExecutionCancelAcknowledgement =
  typeof XcodeExecutionCancelAcknowledgement.infer;

/**
 * Host capability implemented by a process-isolated Xcode extension.
 *
 * Implementations must reserve `(tenantId, idempotencyKey)` before launch,
 * return the stored terminal result for a byte-identical request digest,
 * reject a different digest as `idempotency_conflict`, and consume each
 * `(keyId, nonce, sequence)` once. Cancellation is correlated but does not
 * replace the required terminal result. A host that cannot authenticate,
 * persist deduplication state, enforce the immutable binding, or apply the
 * requested limits must reject before invoking any tool.
 */
export interface XcodeExecutionExtension {
  readonly contractVersion: typeof XCODE_EXECUTION_CONTRACT_VERSION;
  execute(request: XcodeExecutionRequest): Promise<XcodeExecutionResult>;
  cancel(
    request: XcodeExecutionCancelRequest,
  ): Promise<XcodeExecutionCancelAcknowledgement>;
}

/**
 * Cross-message conformance checks a consumer applies after both schemas have
 * validated. Authentication verification and digest recomputation are
 * separate mandatory trust-boundary checks owned by the host.
 */
export function getXcodeExecutionResultConformanceIssues(
  request: XcodeExecutionRequest,
  terminal: XcodeExecutionResult,
): string[] {
  const issues: string[] = [];
  const result = terminal.result;
  if (result.requestId !== request.requestId) issues.push("requestId_mismatch");
  if (result.requestDigest !== request.requestDigest)
    issues.push("requestDigest_mismatch");
  if (result.correlationId !== request.delivery.correlationId)
    issues.push("correlationId_mismatch");
  if (result.idempotencyKey !== request.delivery.idempotencyKey)
    issues.push("idempotencyKey_mismatch");
  if (result.nonce !== request.delivery.nonce) issues.push("nonce_mismatch");
  if (result.sequence !== request.delivery.sequence)
    issues.push("sequence_mismatch");
  if (result.cancellationId !== request.delivery.cancellationId)
    issues.push("cancellationId_mismatch");
  if (result.operationDigest !== request.operationDigest)
    issues.push("operationDigest_mismatch");
  if (!sameBinding(result.binding, request.binding))
    issues.push("binding_mismatch");

  const artifactPolicy = request.limits.artifacts;
  if (result.artifacts.artifacts.length > artifactPolicy.maxCount)
    issues.push("artifact_count_exceeded");
  if (result.artifacts.totalByteCount > artifactPolicy.maxTotalBytes)
    issues.push("artifact_total_bytes_exceeded");
  for (const artifact of result.artifacts.artifacts) {
    if (artifact.byteCount > artifactPolicy.maxArtifactBytes)
      issues.push("artifact_bytes_exceeded");
    if (!artifactPolicy.allowedKinds.includes(artifact.kind))
      issues.push("artifact_kind_not_allowed");
  }

  const elapsed = Date.parse(result.completedAt) - Date.parse(result.startedAt);
  if (elapsed > request.limits.timeoutMs + request.limits.cancellationGraceMs) {
    issues.push("terminal_deadline_exceeded");
  }
  if (Date.parse(result.completedAt) > Date.parse(request.delivery.expiresAt))
    issues.push("delivery_expired_before_completion");

  return [...new Set(issues)];
}

/** Product-owned conformance hook consumed through the generic core seam. */
export const XCODE_EXECUTION_CONFORMANCE: RuntimeExtensionConformance<
  XcodeExecutionRequest,
  XcodeExecutionResult
> = Object.freeze({
  getResultIssues: getXcodeExecutionResultConformanceIssues,
});

function sameBinding(
  left: XcodeExecutionBinding,
  right: XcodeExecutionBinding,
): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.deploymentId === right.deploymentId &&
    left.plan.id === right.plan.id &&
    left.plan.revision === right.plan.revision &&
    left.plan.digest === right.plan.digest &&
    left.source.repositoryId === right.source.repositoryId &&
    left.source.revision === right.source.revision &&
    left.source.treeDigest === right.source.treeDigest &&
    left.source.cleanTreeRequired === right.source.cleanTreeRequired &&
    left.workspace.id === right.workspace.id &&
    left.workspace.rootId === right.workspace.rootId &&
    left.workspace.snapshotDigest === right.workspace.snapshotDigest &&
    left.workspace.readOnlySource === right.workspace.readOnlySource &&
    left.stage.id === right.stage.id &&
    left.stage.sequence === right.stage.sequence &&
    left.stage.digest === right.stage.digest
  );
}
