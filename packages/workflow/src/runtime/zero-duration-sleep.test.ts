import { describe, expect, test } from "bun:test";

import { createDefaultDirectorRegistry } from "@intx/agent";

import { defineWorkflow, sleep } from "../definition/index";
import { createInMemoryBlobSubstrate } from "../runlocal/blob-substrate";
import { createInMemoryRepoStore } from "../runlocal/repo-store";
import { createInMemorySignalChannel } from "../runlocal/signal-channel";
import { createNoopDrainController } from "./drain";
import type { WorkflowRuntimeEnv } from "./env";
import { runtimeRun } from "./run";

describe("zero-duration sleep", () => {
  test("completes as an immediate no-op without arming the scheduler", async () => {
    const definition = defineWorkflow({
      id: "zero-duration-sleep",
      trigger: { type: "manual" },
      steps: { done: sleep({ duration: 0 }) },
    });
    const repoStore = createInMemoryRepoStore();
    let scheduleCalls = 0;
    const env: WorkflowRuntimeEnv = {
      repoStore,
      scheduler: {
        scheduleIn() {
          scheduleCalls += 1;
          return () => undefined;
        },
      },
      signalChannel: createInMemorySignalChannel(),
      blobs: createInMemoryBlobSubstrate(),
      directors: createDefaultDirectorRegistry(),
      authorize: async () => ({
        effect: "allow",
        matchingGrants: [],
        resolvedBy: null,
      }),
      invokeStep: async () => {
        throw new Error("zero-duration sleep must not invoke an agent");
      },
      spawnChild: async () => ({ terminalStatus: "completed" }),
      clock: () => new Date("2026-07-17T07:00:00.000Z"),
      newId: (prefix) => `${prefix}-fixed`,
      drain: createNoopDrainController(definition),
    };

    const result = await runtimeRun(definition, env, {
      runId: "run-zero-duration",
      triggerPayload: {},
    }).complete;
    const log = await repoStore.read("run-zero-duration");

    expect(result.terminalStatus).toBe("completed");
    expect(result.outputs.done).toBeNull();
    expect(scheduleCalls).toBe(0);
    expect(log.map((event) => event.kind)).toEqual([
      "RunStarted",
      "StepStarted",
      "StepCompleted",
      "RunCompleted",
    ]);
    expect(log.some((event) => event.kind === "TimerSet")).toBe(false);
    expect(log.some((event) => event.kind === "TimerFired")).toBe(false);
  });
});
