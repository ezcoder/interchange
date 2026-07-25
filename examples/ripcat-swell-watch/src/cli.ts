import { isAbsolute } from "node:path";

import { getLogger, setup } from "@intx/log";
import { runLocal } from "@intx/workflow";

import { createRipCatSwellWatchHandler } from "./handler";
import {
  RIPCAT_SWELL_WATCH_HANDLER,
  ripcatSwellWatchWorkflow,
} from "./workflow";

await setup({ dev: true });

const logger = getLogger(["ripcat", "swell-watch"]);

export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const repoPath = env["RIPCAT_REPO"];
  if (repoPath === undefined || !isAbsolute(repoPath)) {
    logger.error`RIPCAT_REPO must be an absolute path to the RipCat checkout`;
    return 2;
  }
  const liveValue = env["RIPCAT_SWELL_WATCH_LIVE"] ?? "false";
  if (liveValue !== "true" && liveValue !== "false") {
    logger.error`RIPCAT_SWELL_WATCH_LIVE must be true or false`;
    return 2;
  }

  const handler = createRipCatSwellWatchHandler({
    repoPath,
    live: liveValue === "true",
  });
  const once = argv.includes("--once");

  try {
    await runCycle(handler);
    while (!once) {
      const delay = millisecondsUntilNextHalfHour(new Date());
      logger.info`Next RipCat swell poll in ${String(Math.round(delay / 1_000))} seconds`;
      await wait(delay);
      await runCycle(handler);
    }
    return 0;
  } catch (error) {
    logger.error`RipCat swell workflow failed: ${error instanceof Error ? error.message : String(error)}`;
    return 1;
  }
}

async function runCycle(
  handler: ReturnType<typeof createRipCatSwellWatchHandler>,
): Promise<void> {
  const result = await runLocal(ripcatSwellWatchWorkflow, {
    actionResolver(ref) {
      if (ref !== RIPCAT_SWELL_WATCH_HANDLER) {
        throw new Error(`Unknown action handler: ${ref}`);
      }
      return handler;
    },
  }).complete;
  if (result.terminalStatus !== "completed") {
    throw new Error(`Workflow ended with ${result.terminalStatus}`);
  }
  const output = result.outputs["monitor"];
  logger.info`RipCat swell cycle completed: ${JSON.stringify(output)}`;
}

export function millisecondsUntilNextHalfHour(now: Date): number {
  const next = new Date(now);
  next.setSeconds(0, 0);
  if (now.getMinutes() < 30) {
    next.setMinutes(30);
  } else {
    next.setHours(now.getHours() + 1, 0, 0, 0);
  }
  return Math.max(1, next.getTime() - now.getTime());
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), process.env);
  if (code !== 0) process.exit(code);
}
