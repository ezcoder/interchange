import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { getConfig, getLogger, resetSync, setup } from "./index";
import { installDefaultConsoleSink } from "./default-sink";

describe("default console sink", () => {
  const warnCaptured: string[] = [];
  /* eslint-disable no-console -- intentional spy on console.warn */
  let originalWarn: typeof console.warn;

  beforeEach(() => {
    warnCaptured.length = 0;
    originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCaptured.push(args.map((a) => String(a)).join(" "));
    };

    resetSync();
    installDefaultConsoleSink();
  });

  afterEach(() => {
    console.warn = originalWarn;
  });
  /* eslint-enable no-console */

  test("importing the module installs a config with the default sink", () => {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--conditions=intx-src",
        "-e",
        [
          'import { getConfig } from "./packages/log/src/index.ts";',
          "const config = getConfig();",
          'if (!config || Object.keys(config.sinks).join(",") !== "default")',
          '  throw new Error("module-load default sink was not installed");',
        ].join("\n"),
      ],
      cwd: `${import.meta.dir}/../../..`,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(child.exitCode).toBe(0);
  });

  test("warn lands on console.warn through the default sink", () => {
    getLogger(["test-default-sink-probe"]).warn`probe`;
    expect(warnCaptured.some((w) => w.includes("probe"))).toBe(true);
  });

  test("setup() replaces the default sink and routes warns through the new sink", async () => {
    const before = getConfig();
    if (!before) {
      throw new Error("default sink installer left getConfig() null");
    }
    expect(Object.keys(before.sinks)).toEqual(["default"]);

    await setup();

    const after = getConfig();
    if (!after) {
      throw new Error("setup() left getConfig() null");
    }
    expect(Object.keys(after.sinks)).toEqual(["console"]);

    warnCaptured.length = 0;
    getLogger(["test-default-sink-probe"]).warn`post-setup-probe`;
    expect(warnCaptured.some((w) => w.includes("post-setup-probe"))).toBe(true);
  });

  test("installDefaultConsoleSink is idempotent when a config is present", () => {
    const before = getConfig();
    installDefaultConsoleSink();
    expect(getConfig()).toBe(before);
  });
});
