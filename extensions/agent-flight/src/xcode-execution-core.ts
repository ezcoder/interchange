import { createPublicKey, sign as nodeSign } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { importPrivateKeyBytes } from "@intx/crypto-node";
import {
  digestXcodeExecutionPayload,
  verifyXcodeExecutionCancelRequestAuthentication,
  verifyXcodeExecutionRequestAuthentication,
} from "./xcode-execution-auth";
import { hexEncode } from "@intx/types";
import {
  XCODE_EXECUTION_CONTRACT_VERSION,
  type ArtifactManifest,
  type XcodeExecutionCancelAcknowledgement,
  type XcodeExecutionCancelRequest,
  type XcodeExecutionRequest,
  type XcodeExecutionResult,
} from "./xcode-execution";

import {
  createXcodeArtifactStore,
  type XcodeArtifactCandidate,
} from "./xcode-artifact-store";
import {
  createXcodeCommandPlan,
  type XcodeCommandPlan,
  XcodePolicyError,
} from "./xcode-command-plan";
import {
  findTenantEnrollment,
  findTrustedKey,
  findWorkspaceEnrollment,
  type XcodeExtensionEnrollment,
  type XcodeTenantEnrollment,
  type XcodeWorkspaceEnrollment,
} from "./xcode-extension-enrollment";
import { createXcodeExecutionReservationStore } from "./xcode-execution-reservation-store";

export type XcodeCommandExecutionOutput = {
  readonly exitCode: number;
  readonly artifacts: readonly XcodeArtifactCandidate[];
};

export type XcodeCommandExecutorOpts = {
  readonly signal: AbortSignal;
  readonly cancellationGraceMs: number;
};

/** Closed process adapter seam used by the enrolled production child. */
export interface XcodeCommandExecutor {
  execute(
    plan: XcodeCommandPlan,
    opts: XcodeCommandExecutorOpts,
  ): Promise<XcodeCommandExecutionOutput>;
}

export interface XcodeExecutionCore {
  execute(request: XcodeExecutionRequest): Promise<XcodeExecutionResult>;
  cancel(
    request: XcodeExecutionCancelRequest,
  ): Promise<XcodeExecutionCancelAcknowledgement>;
}

type TerminalOutcome =
  | { readonly status: "succeeded"; readonly exitCode: 0 }
  | {
      readonly status: "failed";
      readonly exitCode: number;
      readonly errorCode:
        | "tool_failed"
        | "artifact_limit_exceeded"
        | "internal_error";
    }
  | {
      readonly status: "cancelled";
      readonly exitCode: number | null;
      readonly errorCode: "cancelled";
    }
  | {
      readonly status: "timed_out";
      readonly exitCode: number | null;
      readonly errorCode: "timeout";
    }
  | {
      readonly status: "rejected";
      readonly exitCode: null;
      readonly errorCode:
        | "policy_rejected"
        | "binding_mismatch"
        | "approval_invalid"
        | "replay_rejected"
        | "idempotency_conflict";
    };

type ActiveExecution = {
  readonly request: XcodeExecutionRequest;
  readonly cancel: () => void;
};

type SigningKey = {
  readonly keyId: string;
  readonly privateKey: ReturnType<typeof importPrivateKeyBytes>;
};

export async function createXcodeExecutionCore(opts: {
  enrollment: XcodeExtensionEnrollment;
  executor?: XcodeCommandExecutor;
  /** Test-only gate. Production callers must never set this. */
  allowExecutionForTests?: true;
  now?: () => Date;
}): Promise<XcodeExecutionCore> {
  const now = opts.now ?? (() => new Date());
  const signingKey = await loadSigningKey(opts.enrollment);
  const reservationStore = createXcodeExecutionReservationStore(
    path.join(opts.enrollment.storageDir, "state"),
  );
  const artifactStore = createXcodeArtifactStore(
    path.join(opts.enrollment.storageDir, "artifacts"),
  );
  const active = new Map<string, ActiveExecution>();

  async function finish(
    request: XcodeExecutionRequest,
    startedAt: Date,
    outcome: TerminalOutcome,
    artifacts: ArtifactManifest,
    persist: boolean,
  ): Promise<XcodeExecutionResult> {
    const observedCompletion = now();
    const terminalDeadline =
      startedAt.getTime() +
      request.limits.timeoutMs +
      request.limits.cancellationGraceMs;
    const deliveryDeadline = Date.parse(request.delivery.expiresAt);
    const completedAt = new Date(
      Math.min(
        observedCompletion.getTime(),
        terminalDeadline,
        deliveryDeadline,
      ),
    );
    const effectiveStartedAt =
      startedAt.getTime() <= completedAt.getTime() ? startedAt : completedAt;
    const terminal = signTerminal(
      request,
      effectiveStartedAt,
      completedAt,
      outcome,
      artifacts,
      signingKey,
    );
    if (persist) await reservationStore.storeTerminal(request, terminal);
    return terminal;
  }

  async function reject(
    request: XcodeExecutionRequest,
    errorCode: Extract<TerminalOutcome, { status: "rejected" }>["errorCode"],
    persist: boolean,
  ): Promise<XcodeExecutionResult> {
    const rejectedAt = now();
    return finish(
      request,
      rejectedAt,
      { status: "rejected", exitCode: null, errorCode },
      await artifactStore.empty(request),
      persist,
    );
  }

  return {
    async execute(request): Promise<XcodeExecutionResult> {
      const tenant = findTenantEnrollment(
        opts.enrollment,
        request.binding.tenantId,
      );
      if (tenant === null || !authenticateRequest(request, tenant)) {
        return reject(request, "approval_invalid", false);
      }
      if (!requestDigestsMatch(request)) {
        return reject(request, "approval_invalid", false);
      }
      const workspace = findWorkspaceEnrollment(tenant, request.binding);
      if (workspace === null || !workspaceBindingMatches(request, workspace)) {
        return reject(request, "binding_mismatch", false);
      }

      // A previously validated identical request replays its exact stored
      // terminal even after the delivery window closes. New work still has to
      // pass the live validity check below before reservation.
      const existing = await reservationStore.lookup(request);
      if (existing.kind === "stored") return existing.terminal;
      if (existing.kind === "idempotency_conflict") {
        return reject(request, "idempotency_conflict", false);
      }
      if (existing.kind === "replay_rejected") {
        return reject(request, "replay_rejected", false);
      }
      if (!requestIsCurrentlyValid(request, now())) {
        return reject(request, "approval_invalid", false);
      }

      const reservation = await reservationStore.reserve(request);
      if (reservation.kind === "stored") return reservation.terminal;
      if (reservation.kind === "idempotency_conflict") {
        return reject(request, "idempotency_conflict", false);
      }
      if (reservation.kind === "replay_rejected") {
        return reject(request, "replay_rejected", false);
      }

      const requestStateDir = path.join(
        opts.enrollment.storageDir,
        "requests",
        request.binding.tenantId,
        request.requestId,
      );
      await mkdir(requestStateDir, { recursive: true });
      let plan: XcodeCommandPlan;
      try {
        plan = await createXcodeCommandPlan({
          request,
          workspace,
          requestStateDir,
          resolveInputArtifact: artifactStore.resolve,
        });
      } catch (cause) {
        const errorCode =
          cause instanceof XcodePolicyError
            ? "policy_rejected"
            : "binding_mismatch";
        return reject(request, errorCode, true);
      }

      const testExecutionEnabled =
        opts.allowExecutionForTests === true &&
        opts.enrollment.executionMode === "disabled";
      const productionExecutionEnabled =
        opts.allowExecutionForTests !== true &&
        opts.enrollment.executionMode === "simulator_only";
      if (
        opts.executor === undefined ||
        (!testExecutionEnabled && !productionExecutionEnabled)
      ) {
        return reject(request, "policy_rejected", true);
      }

      const startedAt = now();
      const controller = new AbortController();
      let terminate: ((reason: "cancelled" | "timed_out") => void) | undefined;
      const termination = new Promise<"cancelled" | "timed_out">((resolve) => {
        terminate = resolve;
      });
      if (terminate === undefined) {
        throw new Error("failed to initialize Xcode execution termination");
      }
      const cancel = () => {
        controller.abort("cancelled");
        terminate?.("cancelled");
      };
      active.set(request.requestId, { request, cancel });
      const timeout = setTimeout(() => {
        controller.abort("timed_out");
        terminate?.("timed_out");
      }, request.limits.timeoutMs);

      const execution = opts.executor
        .execute(plan, {
          signal: controller.signal,
          cancellationGraceMs: request.limits.cancellationGraceMs,
        })
        .then(
          (output) => ({ kind: "output" as const, output }),
          () => ({ kind: "error" as const }),
        );
      try {
        const first = await Promise.race([
          execution,
          termination.then((reason) =>
            reason === "cancelled"
              ? ({ kind: "cancelled" } as const)
              : ({ kind: "timed_out" } as const),
          ),
        ]);
        if (first.kind === "cancelled" || first.kind === "timed_out") {
          await waitForExecutorOrGrace(
            execution,
            request.limits.cancellationGraceMs + 2_000,
          );
          return finish(
            request,
            startedAt,
            first.kind === "cancelled"
              ? { status: "cancelled", exitCode: null, errorCode: "cancelled" }
              : { status: "timed_out", exitCode: null, errorCode: "timeout" },
            await artifactStore.empty(request),
            true,
          );
        }
        if (first.kind === "error") {
          return finish(
            request,
            startedAt,
            { status: "failed", exitCode: 1, errorCode: "internal_error" },
            await artifactStore.empty(request),
            true,
          );
        }

        const collected = await artifactStore.collect(
          request,
          first.output.artifacts,
        );
        if (collected.limitsExceeded) {
          return finish(
            request,
            startedAt,
            {
              status: "failed",
              exitCode: normalizeFailureExitCode(first.output.exitCode),
              errorCode: "artifact_limit_exceeded",
            },
            collected.manifest,
            true,
          );
        }
        const outcome: TerminalOutcome =
          first.output.exitCode === 0
            ? { status: "succeeded", exitCode: 0 }
            : {
                status: "failed",
                exitCode: normalizeFailureExitCode(first.output.exitCode),
                errorCode: "tool_failed",
              };
        return finish(request, startedAt, outcome, collected.manifest, true);
      } finally {
        clearTimeout(timeout);
        const current = active.get(request.requestId);
        if (current?.request.requestDigest === request.requestDigest) {
          active.delete(request.requestId);
        }
      }
    },

    async cancel(request): Promise<XcodeExecutionCancelAcknowledgement> {
      const keyEnrollment = findCancellationKeyEnrollment(
        opts.enrollment.tenants,
        request.authentication.keyId,
      );
      let status: XcodeExecutionCancelAcknowledgement["status"] = "rejected";
      if (
        keyEnrollment !== null &&
        verifyXcodeExecutionCancelRequestAuthentication(
          request,
          keyEnrollment.key,
        ) &&
        cancellationIsCurrentlyValid(request, now()) &&
        (await reservationStore.consumeCancellation(request))
      ) {
        const stored = await reservationStore.findByRequestId(
          request.requestId,
        );
        if (
          stored !== null &&
          stored.request.binding.tenantId === keyEnrollment.tenantId &&
          cancellationMatchesRequest(request, stored.request)
        ) {
          if (stored.terminal !== undefined) {
            status = "already_terminal";
          } else {
            const running = active.get(request.requestId);
            if (running === undefined) {
              status = "not_found";
            } else {
              running.cancel();
              status = "accepted";
            }
          }
        } else {
          status = stored === null ? "not_found" : "rejected";
        }
      }
      return signCancellationAcknowledgement(
        request,
        status,
        now(),
        signingKey,
      );
    },
  };
}

export function xcodeExecutionIntentPayload(request: XcodeExecutionRequest) {
  return {
    binding: request.binding,
    operation: request.operation,
    limits: request.limits,
  };
}

function authenticateRequest(
  request: XcodeExecutionRequest,
  tenant: XcodeTenantEnrollment,
): boolean {
  const requestKey = findTrustedKey(
    tenant.requestKeys,
    request.authentication.keyId,
  );
  const approvalKey = findTrustedKey(
    tenant.approvalKeys,
    request.approval.authentication.keyId,
  );
  return (
    requestKey !== null &&
    approvalKey !== null &&
    verifyXcodeExecutionRequestAuthentication(request, requestKey, approvalKey)
  );
}

function requestDigestsMatch(request: XcodeExecutionRequest): boolean {
  return (
    request.operationDigest ===
      digestXcodeExecutionPayload(request.operation) &&
    request.intentDigest ===
      digestXcodeExecutionPayload(xcodeExecutionIntentPayload(request))
  );
}

function requestIsCurrentlyValid(
  request: XcodeExecutionRequest,
  now: Date,
): boolean {
  const at = now.getTime();
  const executionDeadline =
    at + request.limits.timeoutMs + request.limits.cancellationGraceMs;
  return (
    at >= Date.parse(request.delivery.issuedAt) &&
    executionDeadline <= Date.parse(request.delivery.expiresAt) &&
    executionDeadline <= Date.parse(request.approval.expiresAt)
  );
}

function workspaceBindingMatches(
  request: XcodeExecutionRequest,
  workspace: XcodeWorkspaceEnrollment,
): boolean {
  return (
    workspace.snapshotDigest === request.binding.workspace.snapshotDigest &&
    workspace.repositoryId === request.binding.source.repositoryId &&
    workspace.revision === request.binding.source.revision &&
    workspace.treeDigest === request.binding.source.treeDigest &&
    workspace.readOnly === request.binding.workspace.readOnlySource
  );
}

async function loadSigningKey(
  enrollment: XcodeExtensionEnrollment,
): Promise<SigningKey> {
  const keyStat = await stat(enrollment.extension.privateKeyPath);
  if (!keyStat.isFile() || (keyStat.mode & 0o077) !== 0) {
    throw new Error(
      "Xcode extension private key must be a regular file with no group/world permissions",
    );
  }
  const seed = new Uint8Array(
    await readFile(enrollment.extension.privateKeyPath),
  );
  const privateKey = importPrivateKeyBytes(seed);
  const publicDer = createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  const publicKeyHex = publicDer
    .subarray(publicDer.length - 32)
    .toString("hex");
  if (publicKeyHex !== enrollment.extension.publicKeyHex) {
    throw new Error(
      "Xcode extension private key does not match its enrolled public key",
    );
  }
  return { keyId: enrollment.extension.keyId, privateKey };
}

function signTerminal(
  request: XcodeExecutionRequest,
  startedAt: Date,
  completedAt: Date,
  outcome: TerminalOutcome,
  artifacts: ArtifactManifest,
  key: SigningKey,
): XcodeExecutionResult {
  const result = {
    terminal: true as const,
    requestId: request.requestId,
    requestDigest: request.requestDigest,
    correlationId: request.delivery.correlationId,
    idempotencyKey: request.delivery.idempotencyKey,
    nonce: request.delivery.nonce,
    sequence: request.delivery.sequence,
    cancellationId: request.delivery.cancellationId,
    binding: request.binding,
    operationDigest: request.operationDigest,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    outcome,
    artifacts,
  };
  const terminalDigest = digestXcodeExecutionPayload(result);
  return {
    kind: "xcode.execution-result",
    contractVersion: XCODE_EXECUTION_CONTRACT_VERSION,
    terminalDigest,
    result,
    authentication: signDigest(terminalDigest, key),
  };
}

function signCancellationAcknowledgement(
  request: XcodeExecutionCancelRequest,
  status: XcodeExecutionCancelAcknowledgement["status"],
  acknowledgedAt: Date,
  key: SigningKey,
): XcodeExecutionCancelAcknowledgement {
  const body = {
    kind: "xcode.execution-cancel-acknowledgement" as const,
    contractVersion: XCODE_EXECUTION_CONTRACT_VERSION,
    cancelRequestId: request.cancelRequestId,
    requestId: request.requestId,
    correlationId: request.correlationId,
    cancellationId: request.cancellationId,
    status,
    acknowledgedAt: acknowledgedAt.toISOString(),
  };
  const acknowledgementDigest = digestXcodeExecutionPayload(body);
  return {
    ...body,
    acknowledgementDigest,
    authentication: signDigest(acknowledgementDigest, key),
  };
}

function signDigest(digest: string, key: SigningKey) {
  const signature = nodeSign(
    null,
    new TextEncoder().encode(digest),
    key.privateKey,
  );
  return {
    algorithm: "ed25519" as const,
    keyId: key.keyId,
    payloadDigest: digest,
    signature: hexEncode(signature),
  };
}

function normalizeFailureExitCode(exitCode: number): number {
  if (!Number.isInteger(exitCode) || exitCode < 1 || exitCode > 255) return 1;
  return exitCode;
}

async function waitForExecutorOrGrace(
  execution: Promise<unknown>,
  graceMs: number,
): Promise<void> {
  await Promise.race([
    execution.then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
  ]);
}

function findCancellationKeyEnrollment(
  tenants: readonly XcodeTenantEnrollment[],
  keyId: string,
): {
  tenantId: string;
  key: NonNullable<ReturnType<typeof findTrustedKey>>;
} | null {
  const matches = tenants.flatMap((tenant) => {
    const key = findTrustedKey(tenant.cancellationKeys, keyId);
    return key === null ? [] : [{ tenantId: tenant.tenantId, key }];
  });
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function cancellationIsCurrentlyValid(
  request: XcodeExecutionCancelRequest,
  now: Date,
): boolean {
  const at = now.getTime();
  return (
    at >= Date.parse(request.issuedAt) && at < Date.parse(request.expiresAt)
  );
}

function cancellationMatchesRequest(
  cancellation: XcodeExecutionCancelRequest,
  request: XcodeExecutionRequest,
): boolean {
  return (
    cancellation.requestDigest === request.requestDigest &&
    cancellation.correlationId === request.delivery.correlationId &&
    cancellation.cancellationId === request.delivery.cancellationId
  );
}
