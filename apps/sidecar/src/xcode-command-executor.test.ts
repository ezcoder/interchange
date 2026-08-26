import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { XcodeExecutionRequest } from "@intx/types/xcode-execution";

import {
  createXcodeCommandExecutorForTests,
  type DirectProcessHandle,
  type DirectProcessSpawner,
} from "./xcode-command-executor";
import {
  createXcodeCommandPlan,
  type XcodeCommandPlan,
} from "./xcode-command-plan";
import type { XcodeWorkspaceEnrollment } from "./xcode-extension-enrollment";

const contractFixture = `${import.meta.dir}/../../../packages/types/conformance/xcode-execution/v1/valid/request-xcodebuild.json`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function createAuthorizedPlan(): Promise<XcodeCommandPlan> {
  const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-executor-"));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, "App.xcworkspace"));
  const state = path.join(root, ".state");
  await mkdir(state);
  const raw: unknown = await Bun.file(contractFixture).json();
  const request = XcodeExecutionRequest.assert(raw);
  const workspace: XcodeWorkspaceEnrollment = {
    workspaceId: "workspace_01",
    rootId: "root_checked_out_source",
    rootPath: root,
    manifestPath: path.join(root, ".interchange-xcode-snapshot.json"),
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
  return createXcodeCommandPlan({
    request,
    workspace,
    requestStateDir: state,
    resolveInputArtifact: async () => {
      throw new Error("unexpected input artifact");
    },
  });
}

function deferredExit() {
  let resolve:
    | ((value: { exitCode: number | null; signal: string | null }) => void)
    | undefined;
  const promise = new Promise<{
    exitCode: number | null;
    signal: string | null;
  }>((done) => {
    resolve = done;
  });
  if (resolve === undefined) throw new Error("failed to create deferred exit");
  return { promise, resolve };
}

describe("production Xcode command executor boundary", () => {
  test("directly spawns only an authorized plan with the fixed environment", async () => {
    const plan = await createAuthorizedPlan();
    const exit = deferredExit();
    const invocations: Parameters<DirectProcessSpawner["spawn"]>[0][] = [];
    const spawner: DirectProcessSpawner = {
      spawn(invocation): DirectProcessHandle {
        invocations.push(invocation);
        exit.resolve({ exitCode: 0, signal: null });
        return { pid: 4321, exited: exit.promise };
      },
      signalProcessGroup() {
        throw new Error("unexpected signal");
      },
    };
    const fixedEnvironment = Object.freeze({
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: "/fixed/home",
    });
    const executor = createXcodeCommandExecutorForTests({
      fixedEnvironment,
      spawner,
    });
    const output = await executor.execute(plan, {
      signal: new AbortController().signal,
      cancellationGraceMs: 10,
    });

    expect(output.exitCode).toBe(0);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toEqual({
      executable: plan.executable,
      args: plan.args,
      cwd: plan.cwd,
      env: fixedEnvironment,
    });
    expect("shell" in (invocations[0] ?? {})).toBe(false);
  });

  test("rejects a fabricated executable, argv, cwd, and artifact plan before spawn", async () => {
    const authorized = await createAuthorizedPlan();
    const fabricated: XcodeCommandPlan = {
      ...authorized,
      args: [...authorized.args, "OTHER_SWIFT_FLAGS=$(touch /tmp/no)"],
    };
    let spawned = false;
    const executor = createXcodeCommandExecutorForTests({
      fixedEnvironment: {},
      spawner: {
        spawn() {
          spawned = true;
          return {
            pid: 1,
            exited: Promise.resolve({ exitCode: 0, signal: null }),
          };
        },
        signalProcessGroup() {
          return undefined;
        },
      },
    });

    await expect(
      executor.execute(fabricated, {
        signal: new AbortController().signal,
        cancellationGraceMs: 0,
      }),
    ).rejects.toThrow("not issued by the closed planner");
    expect(spawned).toBe(false);
  });

  test("terminates the whole process group with TERM, grace, then KILL", async () => {
    const plan = await createAuthorizedPlan();
    const exit = deferredExit();
    const signals: string[] = [];
    let markSpawned: (() => void) | undefined;
    const spawned = new Promise<void>((resolve) => {
      markSpawned = resolve;
    });
    const executor = createXcodeCommandExecutorForTests({
      fixedEnvironment: {},
      spawner: {
        spawn() {
          markSpawned?.();
          return { pid: 9876, exited: exit.promise };
        },
        signalProcessGroup(pid, signal) {
          signals.push(`${String(pid)}:${signal}`);
          if (signal === "SIGKILL") {
            exit.resolve({ exitCode: null, signal: "SIGKILL" });
          }
        },
      },
    });
    const controller = new AbortController();
    const execution = executor.execute(plan, {
      signal: controller.signal,
      cancellationGraceMs: 5,
    });
    await spawned;
    controller.abort("timed_out");

    await expect(execution).rejects.toThrow("process group terminated");
    expect(signals).toEqual(["9876:SIGTERM", "9876:SIGKILL"]);
  });

  test("does not spawn when cancellation already won", async () => {
    const plan = await createAuthorizedPlan();
    const controller = new AbortController();
    controller.abort("cancelled");
    let spawned = false;
    const executor = createXcodeCommandExecutorForTests({
      fixedEnvironment: {},
      spawner: {
        spawn() {
          spawned = true;
          return {
            pid: 1,
            exited: Promise.resolve({ exitCode: 0, signal: null }),
          };
        },
        signalProcessGroup() {
          return undefined;
        },
      },
    });

    await expect(
      executor.execute(plan, {
        signal: controller.signal,
        cancellationGraceMs: 0,
      }),
    ).rejects.toThrow("before direct spawn");
    expect(spawned).toBe(false);
  });
});
