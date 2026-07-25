import { describe, expect, test } from "bun:test";

import {
  createRipCatSwellWatchHandler,
  millisecondsUntilNextHalfHour,
  RIPCAT_SWELL_WATCH_CRON,
  RIPCAT_SWELL_WATCH_HANDLER,
  ripcatSwellWatchWorkflow,
  type ProcessResult,
} from "@intx/example-ripcat-swell-watch";
import { runLocal } from "@intx/workflow";

describe("RipCat swell watch workflow", () => {
  test("declares the half-hour schedule", () => {
    expect(ripcatSwellWatchWorkflow.triggers).toEqual([
      { type: "schedule", cron: RIPCAT_SWELL_WATCH_CRON },
    ]);
    expect(RIPCAT_SWELL_WATCH_CRON).toBe("*/30 * * * *");
  });

  test("runs the dry action without a live flag", async () => {
    const commands: (readonly string[])[] = [];
    const output: ProcessResult = {
      exitCode: 0,
      stdout: '{"status":"no_event"}\n',
      stderr: "",
    };
    const handler = createRipCatSwellWatchHandler({
      repoPath: "/tmp/ripcat",
      live: false,
      async runProcess(command) {
        commands.push(command);
        return output;
      },
    });
    const result = await runLocal(ripcatSwellWatchWorkflow, {
      actionResolver(ref) {
        expect(ref).toBe(RIPCAT_SWELL_WATCH_HANDLER);
        return handler;
      },
    }).complete;

    expect(result.terminalStatus).toBe("completed");
    expect(commands).toEqual([
      ["bash", "/tmp/ripcat/marketing/tools/instagram/run-swell-watch.sh"],
    ]);
    expect(result.outputs["monitor"]).toEqual(output);
  });

  test("adds live only when explicitly enabled", async () => {
    const commands: (readonly string[])[] = [];
    const handler = createRipCatSwellWatchHandler({
      repoPath: "/tmp/ripcat",
      live: true,
      async runProcess(command) {
        commands.push(command);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await runLocal(ripcatSwellWatchWorkflow, {
      actionResolver: () => handler,
    }).complete;

    expect(commands[0]).toContain("--live");
  });

  test("aligns polls to the next half-hour boundary", () => {
    expect(
      millisecondsUntilNextHalfHour(new Date("2026-07-24T12:12:15.000Z")),
    ).toBe(17 * 60 * 1_000 + 45 * 1_000);
    expect(
      millisecondsUntilNextHalfHour(new Date("2026-07-24T12:45:00.000Z")),
    ).toBe(15 * 60 * 1_000);
  });
});
