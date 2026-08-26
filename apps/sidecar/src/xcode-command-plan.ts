import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import type {
  XcodeArtifactKind,
  XcodeExecutionOperation,
  XcodeExecutionRequest,
} from "@intx/types/xcode-execution";

import type { XcodeWorkspaceEnrollment } from "./xcode-extension-enrollment";

const XCODEBUILD_EXECUTABLE = "/usr/bin/xcodebuild";
const XCRUN_EXECUTABLE = "/usr/bin/xcrun";
const authorizedPlans = new WeakSet<XcodeCommandPlan>();

export type XcodePlannedArtifact = {
  readonly artifactId: string;
  readonly kind: XcodeArtifactKind;
  readonly mediaType:
    | "application/vnd.apple.xcresult"
    | "application/vnd.apple.xcarchive"
    | "application/vnd.apple.app-bundle"
    | "application/json"
    | "image/png"
    | "text/plain";
  readonly outputPath: string;
};

/**
 * Internal invocation plan. It deliberately has no shell string or environment
 * map. Only the fixed production process adapter may consume a plan produced
 * by this module.
 */
export type XcodeCommandPlan = {
  readonly executable: typeof XCODEBUILD_EXECUTABLE | typeof XCRUN_EXECUTABLE;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly workspace: XcodeWorkspaceEnrollment;
  readonly artifacts: readonly XcodePlannedArtifact[];
};

export class XcodePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XcodePolicyError";
  }
}

/** Rejects fabricated plans before they can cross the process boundary. */
export function assertAuthorizedXcodeCommandPlan(plan: XcodeCommandPlan): void {
  if (!authorizedPlans.has(plan)) {
    throw new XcodePolicyError(
      "Xcode command executor received a plan not issued by the closed planner",
    );
  }
}

export async function createXcodeCommandPlan(opts: {
  request: XcodeExecutionRequest;
  workspace: XcodeWorkspaceEnrollment;
  requestStateDir: string;
  resolveInputArtifact: (ref: string) => Promise<string>;
}): Promise<XcodeCommandPlan> {
  const workspaceRoot = await validateWorkspaceBinding(
    opts.request,
    opts.workspace,
  );
  const operation = opts.request.operation;
  validateSimulator(operation, opts.workspace);

  if (operation.tool === "xcodebuild") {
    return authorizePlan(
      await createXcodebuildPlan(
        opts.request,
        workspaceRoot,
        opts.requestStateDir,
      ),
      opts.workspace,
    );
  }
  return authorizePlan(
    await createSimctlPlan(
      operation,
      workspaceRoot,
      opts.requestStateDir,
      opts.resolveInputArtifact,
    ),
    opts.workspace,
  );
}

function authorizePlan(
  plan: Omit<XcodeCommandPlan, "workspace">,
  workspace: XcodeWorkspaceEnrollment,
): XcodeCommandPlan {
  const frozen = Object.freeze({
    ...plan,
    workspace: Object.freeze({
      ...workspace,
      allowedPlatforms: [...workspace.allowedPlatforms],
      allowedSimulatorIds: [...workspace.allowedSimulatorIds],
    }),
    args: Object.freeze([...plan.args]),
    artifacts: Object.freeze(
      plan.artifacts.map((artifact) => Object.freeze({ ...artifact })),
    ),
  });
  authorizedPlans.add(frozen);
  return frozen;
}

async function validateWorkspaceBinding(
  request: XcodeExecutionRequest,
  workspace: XcodeWorkspaceEnrollment,
): Promise<string> {
  const binding = request.binding;
  if (
    workspace.snapshotDigest !== binding.workspace.snapshotDigest ||
    workspace.repositoryId !== binding.source.repositoryId ||
    workspace.revision !== binding.source.revision ||
    workspace.treeDigest !== binding.source.treeDigest ||
    workspace.readOnly !== binding.workspace.readOnlySource ||
    binding.source.cleanTreeRequired !== true
  ) {
    throw new XcodePolicyError(
      "request source/workspace binding does not match the enrolled immutable snapshot",
    );
  }

  let root: string;
  try {
    root = await realpath(workspace.rootPath);
    const rootStat = await stat(root);
    if (!rootStat.isDirectory()) {
      throw new XcodePolicyError("enrolled workspace root is not a directory");
    }
  } catch (cause) {
    if (cause instanceof XcodePolicyError) throw cause;
    throw new XcodePolicyError(
      `enrolled workspace root is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return root;
}

function validateSimulator(
  operation: XcodeExecutionOperation,
  workspace: XcodeWorkspaceEnrollment,
): void {
  if (operation.tool === "xcodebuild") {
    if (operation.action === "archive") {
      throw new XcodePolicyError(
        "archive is not in the simulator verification allowlist",
      );
    }
    if (operation.destination.kind !== "simulator") {
      throw new XcodePolicyError(
        "only simulator destinations are in the verification allowlist",
      );
    }
    if (operation.codeSigning !== "disabled") {
      throw new XcodePolicyError(
        "simulator verification requires code signing to be disabled",
      );
    }
    if (!workspace.allowedPlatforms.includes(operation.destination.platform)) {
      throw new XcodePolicyError(
        `simulator platform ${operation.destination.platform} is not enrolled for this workspace`,
      );
    }
    validateSimulatorId(operation.destination.simulatorId, workspace);
    return;
  }
  validateSimulatorId(operation.simulatorId, workspace);
}

function validateSimulatorId(
  simulatorId: string,
  workspace: XcodeWorkspaceEnrollment,
): void {
  if (!workspace.allowedSimulatorIds.includes(simulatorId)) {
    throw new XcodePolicyError(
      `simulator ${simulatorId} is not enrolled for this workspace`,
    );
  }
}

async function createXcodebuildPlan(
  request: XcodeExecutionRequest,
  workspaceRoot: string,
  requestStateDir: string,
): Promise<Omit<XcodeCommandPlan, "workspace">> {
  const operation = request.operation;
  if (operation.tool !== "xcodebuild") {
    throw new XcodePolicyError("internal planner operation mismatch");
  }
  if (operation.action === "archive") {
    throw new XcodePolicyError(
      "archive is not in the simulator verification allowlist",
    );
  }
  const container = await resolveContainer(
    workspaceRoot,
    operation.container.kind,
    operation.container.relativePath,
  );
  const resultBundlePath = path.join(requestStateDir, "result.xcresult");
  const derivedDataPath = path.join(requestStateDir, "DerivedData");
  const destinationPlatform = simulatorPlatformName(
    operation.destination.kind === "simulator"
      ? operation.destination.platform
      : "ios",
  );
  if (operation.destination.kind !== "simulator") {
    throw new XcodePolicyError("generic destinations are not allowed");
  }

  const containerFlag =
    operation.container.kind === "workspace" ? "-workspace" : "-project";
  return {
    executable: XCODEBUILD_EXECUTABLE,
    cwd: workspaceRoot,
    args: [
      containerFlag,
      container,
      "-scheme",
      operation.scheme,
      "-configuration",
      operation.configuration,
      "-destination",
      `platform=${destinationPlatform},id=${operation.destination.simulatorId}`,
      "-derivedDataPath",
      derivedDataPath,
      "-resultBundlePath",
      resultBundlePath,
      "-disableAutomaticPackageResolution",
      "-onlyUsePackageVersionsFromResolvedFile",
      "CODE_SIGNING_ALLOWED=NO",
      "CODE_SIGNING_REQUIRED=NO",
      xcodebuildAction(operation.action),
    ],
    artifacts: [
      {
        artifactId: `result_${request.requestId}`,
        kind: "xcresult",
        mediaType: "application/vnd.apple.xcresult",
        outputPath: resultBundlePath,
      },
    ],
  };
}

async function resolveContainer(
  workspaceRoot: string,
  kind: "workspace" | "project",
  relativePath: string,
): Promise<string> {
  const expectedExtension =
    kind === "workspace" ? ".xcworkspace" : ".xcodeproj";
  if (!relativePath.endsWith(expectedExtension)) {
    throw new XcodePolicyError(
      `${kind} container must end in ${expectedExtension}`,
    );
  }
  const candidate = path.resolve(workspaceRoot, relativePath);
  if (!isInside(workspaceRoot, candidate)) {
    throw new XcodePolicyError("container path escapes the enrolled root");
  }
  try {
    const resolved = await realpath(candidate);
    if (!isInside(workspaceRoot, resolved)) {
      throw new XcodePolicyError(
        "container symlink resolves outside the enrolled root",
      );
    }
    return resolved;
  } catch (cause) {
    if (cause instanceof XcodePolicyError) throw cause;
    throw new XcodePolicyError(
      `enrolled Xcode container is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

async function createSimctlPlan(
  operation: Exclude<XcodeExecutionOperation, { tool: "xcodebuild" }>,
  workspaceRoot: string,
  requestStateDir: string,
  resolveInputArtifact: (ref: string) => Promise<string>,
): Promise<Omit<XcodeCommandPlan, "workspace">> {
  const prefix = ["simctl", operation.action, operation.simulatorId];
  switch (operation.action) {
    case "boot":
    case "shutdown":
      return {
        executable: XCRUN_EXECUTABLE,
        cwd: workspaceRoot,
        args: prefix,
        artifacts: [],
      };
    case "install": {
      const appPath = await resolveInputArtifact(operation.appArtifactRef);
      return {
        executable: XCRUN_EXECUTABLE,
        cwd: workspaceRoot,
        args: [...prefix, appPath],
        artifacts: [],
      };
    }
    case "launch":
    case "terminate":
      return {
        executable: XCRUN_EXECUTABLE,
        cwd: workspaceRoot,
        args: [...prefix, operation.bundleIdentifier],
        artifacts: [],
      };
    case "screenshot": {
      const outputPath = path.join(
        requestStateDir,
        `${operation.outputArtifactId}.png`,
      );
      return {
        executable: XCRUN_EXECUTABLE,
        cwd: workspaceRoot,
        args: [
          "simctl",
          "io",
          operation.simulatorId,
          "screenshot",
          "--type=png",
          outputPath,
        ],
        artifacts: [
          {
            artifactId: operation.outputArtifactId,
            kind: "screenshot",
            mediaType: "image/png",
            outputPath,
          },
        ],
      };
    }
  }
}

function simulatorPlatformName(
  platform: "ios" | "visionos" | "watchos",
): string {
  switch (platform) {
    case "ios":
      return "iOS Simulator";
    case "visionos":
      return "visionOS Simulator";
    case "watchos":
      return "watchOS Simulator";
  }
}

function xcodebuildAction(
  action: "build" | "test" | "build_for_testing" | "test_without_building",
): string {
  switch (action) {
    case "build":
      return "build";
    case "test":
      return "test";
    case "build_for_testing":
      return "build-for-testing";
    case "test_without_building":
      return "test-without-building";
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}
