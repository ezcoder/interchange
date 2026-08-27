import { createHash } from "node:crypto";

import { hexDecode } from "@intx/types";
import type {
  StageApproval,
  XcodeExecutionCancelAcknowledgement,
  XcodeExecutionCancelRequest,
  XcodeExecutionAuthentication,
  XcodeExecutionRequest,
  XcodeExecutionResult,
} from "./xcode-execution";

import { verifyEd25519 } from "@intx/crypto-node";

export type XcodeExecutionTrustedKey = {
  readonly keyId: string;
  readonly publicKey: Uint8Array;
};

/**
 * Canonical JSON used by the Xcode execution contract's digest fields.
 * Contract schemas contain JSON primitives, arrays, and plain objects only;
 * unsupported JavaScript values fail instead of being silently discarded.
 */
export function canonicalizeXcodeExecutionPayload(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJSON(value));
}

/** Return the contract-form SHA-256 digest for a canonical JSON payload. */
export function digestXcodeExecutionPayload(value: unknown): string {
  const digest = createHash("sha256")
    .update(canonicalizeXcodeExecutionPayload(value))
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * Verify an authentication envelope against a caller-selected trusted key.
 * No public-key material is accepted from the envelope itself.
 */
export function verifyXcodeExecutionAuthentication(
  payload: unknown,
  authentication: XcodeExecutionAuthentication,
  trustedKey: XcodeExecutionTrustedKey,
): boolean {
  if (
    authentication.algorithm !== "ed25519" ||
    authentication.keyId !== trustedKey.keyId
  ) {
    return false;
  }

  const digest = digestXcodeExecutionPayload(payload);
  if (digest !== authentication.payloadDigest) return false;

  try {
    return verifyEd25519(
      new TextEncoder().encode(digest),
      hexDecode(authentication.signature),
      trustedKey.publicKey,
    );
  } catch {
    return false;
  }
}

/**
 * Verify that the structured terminal body has the declared digest and a
 * valid Ed25519 signature from the expected enrolled extension key.
 */
export function verifyXcodeExecutionResultAuthentication(
  result: XcodeExecutionResult,
  trustedKey: XcodeExecutionTrustedKey,
): boolean {
  if (result.terminalDigest !== result.authentication.payloadDigest)
    return false;
  return verifyXcodeExecutionAuthentication(
    result.result,
    result.authentication,
    trustedKey,
  );
}

/** Verify both the request signer and its independently signed approval. */
export function verifyXcodeExecutionRequestAuthentication(
  request: XcodeExecutionRequest,
  requestKey: XcodeExecutionTrustedKey,
  approvalKey: XcodeExecutionTrustedKey,
): boolean {
  if (request.requestDigest !== request.authentication.payloadDigest)
    return false;
  return (
    verifyXcodeExecutionAuthentication(
      xcodeExecutionRequestAuthenticationPayload(request),
      request.authentication,
      requestKey,
    ) && verifyStageApprovalAuthentication(request.approval, approvalKey)
  );
}

/** Verify a single-stage approval against the enrolled approver key. */
export function verifyStageApprovalAuthentication(
  approval: StageApproval,
  trustedKey: XcodeExecutionTrustedKey,
): boolean {
  return verifyXcodeExecutionAuthentication(
    stageApprovalAuthenticationPayload(approval),
    approval.authentication,
    trustedKey,
  );
}

/** Verify a cancellation request independently of its original request. */
export function verifyXcodeExecutionCancelRequestAuthentication(
  request: XcodeExecutionCancelRequest,
  trustedKey: XcodeExecutionTrustedKey,
): boolean {
  if (request.cancelDigest !== request.authentication.payloadDigest)
    return false;
  return verifyXcodeExecutionAuthentication(
    xcodeExecutionCancelRequestAuthenticationPayload(request),
    request.authentication,
    trustedKey,
  );
}

/** Verify the extension-signed cancellation acknowledgement. */
export function verifyXcodeExecutionCancelAcknowledgementAuthentication(
  acknowledgement: XcodeExecutionCancelAcknowledgement,
  trustedKey: XcodeExecutionTrustedKey,
): boolean {
  if (
    acknowledgement.acknowledgementDigest !==
    acknowledgement.authentication.payloadDigest
  ) {
    return false;
  }
  return verifyXcodeExecutionAuthentication(
    xcodeExecutionCancelAcknowledgementAuthenticationPayload(acknowledgement),
    acknowledgement.authentication,
    trustedKey,
  );
}

export function xcodeExecutionRequestAuthenticationPayload(
  request: XcodeExecutionRequest,
) {
  return {
    kind: request.kind,
    contractVersion: request.contractVersion,
    requestId: request.requestId,
    intentDigest: request.intentDigest,
    operationDigest: request.operationDigest,
    binding: request.binding,
    delivery: request.delivery,
    operation: request.operation,
    limits: request.limits,
    approval: request.approval,
  };
}

export function stageApprovalAuthenticationPayload(approval: StageApproval) {
  return {
    kind: approval.kind,
    contractVersion: approval.contractVersion,
    approvalId: approval.approvalId,
    status: approval.status,
    scope: approval.scope,
    approvedByPrincipalId: approval.approvedByPrincipalId,
    approvedAt: approval.approvedAt,
    expiresAt: approval.expiresAt,
    approvedIntentDigest: approval.approvedIntentDigest,
    binding: approval.binding,
  };
}

export function xcodeExecutionCancelRequestAuthenticationPayload(
  request: XcodeExecutionCancelRequest,
) {
  return {
    kind: request.kind,
    contractVersion: request.contractVersion,
    cancelRequestId: request.cancelRequestId,
    requestId: request.requestId,
    requestDigest: request.requestDigest,
    correlationId: request.correlationId,
    cancellationId: request.cancellationId,
    nonce: request.nonce,
    sequence: request.sequence,
    issuedAt: request.issuedAt,
    expiresAt: request.expiresAt,
  };
}

export function xcodeExecutionCancelAcknowledgementAuthenticationPayload(
  acknowledgement: XcodeExecutionCancelAcknowledgement,
) {
  return {
    kind: acknowledgement.kind,
    contractVersion: acknowledgement.contractVersion,
    cancelRequestId: acknowledgement.cancelRequestId,
    requestId: acknowledgement.requestId,
    correlationId: acknowledgement.correlationId,
    cancellationId: acknowledgement.cancellationId,
    status: acknowledgement.status,
    acknowledgedAt: acknowledgement.acknowledgedAt,
  };
}

function canonicalJSON(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        "Xcode execution canonical JSON accepts safe integers only",
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJSON(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const members = entries.map(([key, entry]) => {
      if (entry === undefined) {
        throw new Error(
          "Xcode execution canonical JSON does not accept undefined",
        );
      }
      return `${JSON.stringify(key)}:${canonicalJSON(entry)}`;
    });
    return `{${members.join(",")}}`;
  }
  throw new Error(
    `Xcode execution canonical JSON does not accept ${typeof value}`,
  );
}
