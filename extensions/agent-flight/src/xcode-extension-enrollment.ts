import path from "node:path";

import { type } from "arktype";

import { hexDecode } from "@intx/types";
import type { RuntimeExtensionEnrollment } from "@intx/types/runtime-extensions";
import type { XcodeExecutionTrustedKey } from "./xcode-execution-auth";
import type { XcodeExecutionBinding } from "./xcode-execution";

const Digest = type(/^sha256:[0-9a-f]{64}$/);
const GitRevision = type(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const Identifier = type(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const PublicKeyHex = type(/^[0-9a-f]{64}$/);

const TrustedKeyEnrollment = type({
  "+": "reject",
  keyId: Identifier,
  publicKeyHex: PublicKeyHex,
});

const WorkspaceEnrollment = type({
  "+": "reject",
  workspaceId: Identifier,
  rootId: Identifier,
  rootPath: "string > 0",
  manifestPath: "string > 0",
  snapshotDigest: Digest,
  repositoryId: Identifier,
  revision: GitRevision,
  treeDigest: Digest,
  readOnly: "true",
  allowedPlatforms: type.enumerated("ios", "visionos", "watchos").array(),
  allowedSimulatorIds: Identifier.array(),
});

const TenantEnrollment = type({
  "+": "reject",
  tenantId: Identifier,
  requestKeys: TrustedKeyEnrollment.array(),
  approvalKeys: TrustedKeyEnrollment.array(),
  cancellationKeys: TrustedKeyEnrollment.array(),
  workspaces: WorkspaceEnrollment.array(),
});

export const XcodeExtensionEnrollment = type({
  "+": "reject",
  kind: "'xcode.execution-extension-enrollment'",
  version: "1",
  executionMode: "'disabled' | 'simulator_only'",
  host: type({
    "+": "reject",
    hostId: Identifier,
    policy: "'apple_simulator_only_v1'",
  }),
  extension: type({
    "+": "reject",
    keyId: Identifier,
    publicKeyHex: PublicKeyHex,
    privateKeyPath: "string > 0",
  }),
  storageDir: "string > 0",
  tenants: TenantEnrollment.array(),
});
export type XcodeExtensionEnrollment = typeof XcodeExtensionEnrollment.infer &
  RuntimeExtensionEnrollment<"disabled" | "simulator_only">;
export type XcodeWorkspaceEnrollment = typeof WorkspaceEnrollment.infer;
export type XcodeTenantEnrollment = typeof TenantEnrollment.infer;

export async function readXcodeExtensionEnrollment(
  configPath: string,
): Promise<XcodeExtensionEnrollment> {
  if (!path.isAbsolute(configPath)) {
    throw new Error("Xcode extension enrollment path must be absolute");
  }
  const raw: unknown = await Bun.file(configPath).json();
  const enrollment = XcodeExtensionEnrollment.assert(raw);
  validateEnrollmentSemantics(enrollment);
  return enrollment;
}

export function validateEnrollmentSemantics(
  enrollment: XcodeExtensionEnrollment,
): void {
  if (!path.isAbsolute(enrollment.storageDir)) {
    throw new Error("Xcode extension storageDir must be absolute");
  }
  if (!path.isAbsolute(enrollment.extension.privateKeyPath)) {
    throw new Error("Xcode extension privateKeyPath must be absolute");
  }
  if (
    enrollment.executionMode === "simulator_only" &&
    process.platform !== "darwin"
  ) {
    throw new Error("Xcode simulator execution can only be enrolled on Darwin");
  }

  const tenantIds = new Set<string>();
  const cancellationKeyIds = new Set<string>();
  for (const tenant of enrollment.tenants) {
    if (tenantIds.has(tenant.tenantId)) {
      throw new Error(`Duplicate Xcode tenant enrollment ${tenant.tenantId}`);
    }
    tenantIds.add(tenant.tenantId);
    validateUniqueKeys(tenant.tenantId, "request", tenant.requestKeys);
    validateUniqueKeys(tenant.tenantId, "approval", tenant.approvalKeys);
    validateUniqueKeys(
      tenant.tenantId,
      "cancellation",
      tenant.cancellationKeys,
    );
    for (const key of tenant.cancellationKeys) {
      if (cancellationKeyIds.has(key.keyId)) {
        throw new Error(
          `Cancellation keyId ${key.keyId} is enrolled for more than one tenant`,
        );
      }
      cancellationKeyIds.add(key.keyId);
    }

    const workspaceBindings = new Set<string>();
    for (const workspace of tenant.workspaces) {
      if (!path.isAbsolute(workspace.rootPath)) {
        throw new Error(
          `Xcode workspace rootPath must be absolute for ${tenant.tenantId}/${workspace.workspaceId}`,
        );
      }
      if (!path.isAbsolute(workspace.manifestPath)) {
        throw new Error(
          `Xcode workspace manifestPath must be absolute for ${tenant.tenantId}/${workspace.workspaceId}`,
        );
      }
      if (workspace.allowedPlatforms.length === 0) {
        throw new Error(
          `Xcode workspace ${tenant.tenantId}/${workspace.workspaceId} must allow at least one simulator platform`,
        );
      }
      if (
        new Set(workspace.allowedPlatforms).size !==
        workspace.allowedPlatforms.length
      ) {
        throw new Error(
          `Xcode workspace ${tenant.tenantId}/${workspace.workspaceId} has duplicate allowedPlatforms`,
        );
      }
      if (
        new Set(workspace.allowedSimulatorIds).size !==
        workspace.allowedSimulatorIds.length
      ) {
        throw new Error(
          `Xcode workspace ${tenant.tenantId}/${workspace.workspaceId} has duplicate allowedSimulatorIds`,
        );
      }
      const bindingKey = `${workspace.workspaceId}\u0000${workspace.rootId}`;
      if (workspaceBindings.has(bindingKey)) {
        throw new Error(
          `Duplicate Xcode workspace enrollment ${tenant.tenantId}/${workspace.workspaceId}/${workspace.rootId}`,
        );
      }
      workspaceBindings.add(bindingKey);
    }
  }
}

function validateUniqueKeys(
  tenantId: string,
  role: string,
  keys: readonly { keyId: string; publicKeyHex: string }[],
): void {
  const keyIds = new Set<string>();
  for (const key of keys) {
    if (keyIds.has(key.keyId)) {
      throw new Error(
        `Duplicate ${role} key enrollment ${tenantId}/${key.keyId}`,
      );
    }
    keyIds.add(key.keyId);
  }
}

export function findTenantEnrollment(
  enrollment: XcodeExtensionEnrollment,
  tenantId: string,
): XcodeTenantEnrollment | null {
  return (
    enrollment.tenants.find((tenant) => tenant.tenantId === tenantId) ?? null
  );
}

export function findTrustedKey(
  keys: readonly { keyId: string; publicKeyHex: string }[],
  keyId: string,
): XcodeExecutionTrustedKey | null {
  const enrollment = keys.find((key) => key.keyId === keyId);
  if (enrollment === undefined) return null;
  return {
    keyId: enrollment.keyId,
    publicKey: hexDecode(enrollment.publicKeyHex),
  };
}

export function findWorkspaceEnrollment(
  tenant: XcodeTenantEnrollment,
  binding: XcodeExecutionBinding,
): XcodeWorkspaceEnrollment | null {
  return (
    tenant.workspaces.find(
      (workspace) =>
        workspace.workspaceId === binding.workspace.id &&
        workspace.rootId === binding.workspace.rootId,
    ) ?? null
  );
}
