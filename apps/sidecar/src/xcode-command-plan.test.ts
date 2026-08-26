import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  XcodeExecutionRequest,
  type XcodeExecutionOperation,
} from "@intx/types/xcode-execution";

import { createXcodeCommandPlan, XcodePolicyError } from "./xcode-command-plan";
import type { XcodeWorkspaceEnrollment } from "./xcode-extension-enrollment";

const fixtureRoot = `${import.meta.dir}/../test-fixtures/xcode-execution`;
const contractFixture = `${import.meta.dir}/../../../packages/types/conformance/xcode-execution/v1/valid/request-xcodebuild.json`;
const temporaryDirectories: string[] = [];

async function makeWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-plan-"));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, "App.xcworkspace"));
  const state = path.join(root, ".state", "request_01");
  await mkdir(state, { recursive: true });
  return { root, state };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function requestWithOperation(operation?: XcodeExecutionOperation) {
  const raw: unknown = await Bun.file(contractFixture).json();
  const request = XcodeExecutionRequest.assert(raw);
  return XcodeExecutionRequest.assert({
    ...request,
    ...(operation === undefined ? {} : { operation }),
  });
}

function workspaceEnrollment(rootPath: string): XcodeWorkspaceEnrollment {
  return {
    workspaceId: "workspace_01",
    rootId: "root_checked_out_source",
    rootPath,
    manifestPath: path.join(rootPath, ".interchange-xcode-snapshot.json"),
    snapshotDigest:
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    repositoryId: "repo_app",
    revision: "1111111111111111111111111111111111111111",
    treeDigest:
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readOnly: true,
    allowedPlatforms: ["ios"],
    allowedSimulatorIds: ["simulator_fixture_01"],
  };
}

describe("Xcode command planning", () => {
  test("generates the fixture-locked simulator test argv without shell or env", async () => {
    const { root, state } = await makeWorkspace();
    const request = await requestWithOperation();
    const plan = await createXcodeCommandPlan({
      request,
      workspace: workspaceEnrollment(root),
      requestStateDir: state,
      resolveInputArtifact: async () => {
        throw new Error("unexpected artifact resolution");
      },
    });
    const fixture: unknown = await Bun.file(
      `${fixtureRoot}/simulator-test-plan.json`,
    ).json();
    if (
      fixture === null ||
      typeof fixture !== "object" ||
      !("executable" in fixture) ||
      typeof fixture.executable !== "string" ||
      !("argsWithPlaceholders" in fixture) ||
      !Array.isArray(fixture.argsWithPlaceholders) ||
      !fixture.argsWithPlaceholders.every((entry) => typeof entry === "string")
    ) {
      throw new Error("simulator plan fixture is invalid");
    }
    const canonicalRoot = await realpath(root);
    const expectedArgs = fixture.argsWithPlaceholders.map((entry) =>
      entry
        .replace("$WORKSPACE_ROOT", canonicalRoot)
        .replace("$REQUEST_STATE_DIR", state),
    );

    expect(String(plan.executable)).toBe(fixture.executable);
    expect(plan.cwd).toBe(canonicalRoot);
    expect(plan.args).toEqual(expectedArgs);
    expect("env" in plan).toBe(false);
    expect("shell" in plan).toBe(false);
    expect(plan.artifacts).toEqual([
      {
        artifactId: "result_request_01",
        kind: "xcresult",
        mediaType: "application/vnd.apple.xcresult",
        outputPath: path.join(state, "result.xcresult"),
      },
    ]);
  });

  test("rejects archive, generic/device-style destinations, signing, and unenrolled simulators", async () => {
    const { root, state } = await makeWorkspace();
    const base = (await requestWithOperation()).operation;
    if (base.tool !== "xcodebuild") throw new Error("fixture mismatch");
    const disallowed: XcodeExecutionOperation[] = [
      { ...base, action: "archive" },
      {
        ...base,
        destination: { kind: "generic", platform: "ios" },
      },
      { ...base, codeSigning: "workspace_configured" },
      {
        ...base,
        destination: {
          kind: "simulator",
          platform: "ios",
          simulatorId: "simulator_not_enrolled",
        },
      },
    ];

    for (const operation of disallowed) {
      const request = await requestWithOperation(operation);
      expect(
        createXcodeCommandPlan({
          request,
          workspace: workspaceEnrollment(root),
          requestStateDir: state,
          resolveInputArtifact: async () => "unused",
        }),
      ).rejects.toBeInstanceOf(XcodePolicyError);
    }
  });

  test("rejects a container symlink that escapes the enrolled root", async () => {
    const { root, state } = await makeWorkspace();
    const outside = await mkdtemp(
      path.join(os.tmpdir(), "intx-xcode-outside-"),
    );
    temporaryDirectories.push(outside);
    await mkdir(path.join(outside, "Escape.xcworkspace"));
    await symlink(
      path.join(outside, "Escape.xcworkspace"),
      path.join(root, "Escape.xcworkspace"),
    );
    const base = (await requestWithOperation()).operation;
    if (base.tool !== "xcodebuild") throw new Error("fixture mismatch");
    const request = await requestWithOperation({
      ...base,
      container: { kind: "workspace", relativePath: "Escape.xcworkspace" },
    });

    expect(
      createXcodeCommandPlan({
        request,
        workspace: workspaceEnrollment(root),
        requestStateDir: state,
        resolveInputArtifact: async () => "unused",
      }),
    ).rejects.toThrow("outside the enrolled root");
  });

  test("maps simctl screenshot and install from typed fields only", async () => {
    const { root, state } = await makeWorkspace();
    const base = await requestWithOperation();
    const screenshot = await requestWithOperation({
      tool: "xcrun",
      subtool: "simctl",
      action: "screenshot",
      simulatorId: "simulator_fixture_01",
      outputArtifactId: "screen_01",
      format: "png",
    });
    const screenshotPlan = await createXcodeCommandPlan({
      request: screenshot,
      workspace: workspaceEnrollment(root),
      requestStateDir: state,
      resolveInputArtifact: async () => "unused",
    });
    expect(screenshotPlan.args).toEqual([
      "simctl",
      "io",
      "simulator_fixture_01",
      "screenshot",
      "--type=png",
      path.join(state, "screen_01.png"),
    ]);

    const install = XcodeExecutionRequest.assert({
      ...base,
      operation: {
        tool: "xcrun",
        subtool: "simctl",
        action: "install",
        simulatorId: "simulator_fixture_01",
        appArtifactRef: "artifact:app_fixture",
      },
    });
    const installPlan = await createXcodeCommandPlan({
      request: install,
      workspace: workspaceEnrollment(root),
      requestStateDir: state,
      resolveInputArtifact: async (ref) => {
        expect(ref).toBe("artifact:app_fixture");
        return path.join(state, "inputs", "app_fixture");
      },
    });
    expect(installPlan.args).toEqual([
      "simctl",
      "install",
      "simulator_fixture_01",
      path.join(state, "inputs", "app_fixture"),
    ]);
  });
});
