import { isAbsolute, join } from "node:path";

import type { ActionHandler } from "@intx/workflow";

export type ProcessResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export interface RipCatSwellWatchHandlerOptions {
  repoPath: string;
  live: boolean;
  runProcess?: (
    command: readonly string[],
    cwd: string,
    signal: AbortSignal,
  ) => Promise<ProcessResult>;
}

export function createRipCatSwellWatchHandler(
  options: RipCatSwellWatchHandlerOptions,
): ActionHandler {
  if (!isAbsolute(options.repoPath)) {
    throw new Error("RipCat repository path must be absolute");
  }
  const runProcess = options.runProcess ?? runSwellWatchProcess;

  return async (_input, ctx, signal) =>
    ctx.perform({
      effectId: "poll-generate-publish",
      capability: "process:spawn",
      run: async () => {
        const script = join(
          options.repoPath,
          "marketing/tools/instagram/run-swell-watch.sh",
        );
        const command = ["bash", script, ...(options.live ? ["--live"] : [])];
        const result = await runProcess(command, options.repoPath, signal);
        if (result.exitCode !== 0) {
          throw new Error(
            `RipCat swell watch failed with exit ${String(result.exitCode)}: ${result.stderr.trim()}`,
          );
        }
        return result;
      },
    });
}

async function runSwellWatchProcess(
  command: readonly string[],
  cwd: string,
  signal: AbortSignal,
): Promise<ProcessResult> {
  const subprocess = Bun.spawn([...command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const abort = (): void => {
    subprocess.kill();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
