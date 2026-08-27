import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { type } from "arktype";

import { digestXcodeExecutionPayload } from "./xcode-execution-auth";

import type { XcodeExtensionEnrollment } from "./xcode-extension-enrollment";
import { verifyEnrolledWorkspaceSnapshot } from "./xcode-workspace-snapshot";

const HOST_STATE_NAME = "host-enrollment.json";
const HostEnrollmentState = type({
  "+": "reject",
  kind: "'xcode.execution-host-enrollment'",
  version: "1",
  hostId: "string",
  policy: "'apple_simulator_only_v1'",
  configurationDigest: /^sha256:[0-9a-f]{64}$/,
  enrolledAt: "string",
  stateDigest: /^sha256:[0-9a-f]{64}$/,
});
export type XcodeHostEnrollmentState = typeof HostEnrollmentState.infer;

export async function enrollProductionXcodeHost(
  enrollment: XcodeExtensionEnrollment,
  now: Date = new Date(),
): Promise<XcodeHostEnrollmentState> {
  if (enrollment.executionMode !== "simulator_only") {
    throw new Error(
      "host enrollment requires executionMode simulator_only; disabled remains the default",
    );
  }
  await verifyProductionPrerequisites(enrollment);
  const state = createHostState(enrollment, now);
  const stateDir = path.join(enrollment.storageDir, "host");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const statePath = path.join(stateDir, HOST_STATE_NAME);
  const temporaryPath = `${statePath}.tmp-${randomBytes(8).toString("hex")}`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporaryPath, statePath);
  return state;
}

export async function verifyProductionXcodeHostEnrollment(
  enrollment: XcodeExtensionEnrollment,
): Promise<XcodeHostEnrollmentState> {
  if (enrollment.executionMode !== "simulator_only") {
    throw new Error(
      "production host state is invalid while execution is disabled",
    );
  }
  const statePath = path.join(enrollment.storageDir, "host", HOST_STATE_NAME);
  const stateStat = await stat(statePath);
  if (!stateStat.isFile() || (stateStat.mode & 0o077) !== 0) {
    throw new Error(
      "Xcode host enrollment state must be a regular file with no group/world permissions",
    );
  }
  const raw: unknown = JSON.parse(await readFile(statePath, "utf8"));
  const state = HostEnrollmentState.assert(raw);
  const expected = createHostState(enrollment, new Date(state.enrolledAt));
  if (
    state.hostId !== enrollment.host.hostId ||
    state.policy !== enrollment.host.policy ||
    state.configurationDigest !== expected.configurationDigest ||
    state.stateDigest !== expected.stateDigest ||
    Number.isNaN(Date.parse(state.enrolledAt))
  ) {
    throw new Error(
      "Xcode host enrollment state does not match the current enrollment",
    );
  }
  await verifyProductionPrerequisites(enrollment);
  return state;
}

function createHostState(
  enrollment: XcodeExtensionEnrollment,
  now: Date,
): XcodeHostEnrollmentState {
  if (Number.isNaN(now.getTime()))
    throw new Error("host enrollment time is invalid");
  const body = {
    kind: "xcode.execution-host-enrollment" as const,
    version: 1 as const,
    hostId: enrollment.host.hostId,
    policy: enrollment.host.policy,
    configurationDigest: digestXcodeExecutionPayload(enrollment),
    enrolledAt: now.toISOString(),
  };
  return HostEnrollmentState.assert({
    ...body,
    stateDigest: digestXcodeExecutionPayload(body),
  });
}

async function verifyProductionPrerequisites(
  enrollment: XcodeExtensionEnrollment,
): Promise<void> {
  if (process.platform !== "darwin") {
    throw new Error("Xcode production host enrollment requires Darwin");
  }
  await Promise.all([
    verifyFixedExecutable("/usr/bin/xcodebuild"),
    verifyFixedExecutable("/usr/bin/xcrun"),
    ...enrollment.tenants.flatMap((tenant) =>
      tenant.workspaces.map(verifyEnrolledWorkspaceSnapshot),
    ),
  ]);
}

async function verifyFixedExecutable(executable: string): Promise<void> {
  const executableStat = await stat(executable);
  if (!executableStat.isFile() || (executableStat.mode & 0o111) === 0) {
    throw new Error(`fixed Xcode executable is unavailable: ${executable}`);
  }
}
