import { action, defineWorkflow } from "@intx/workflow";

export const RIPCAT_SWELL_WATCH_HANDLER = "ripcat.swell-watch";
export const RIPCAT_SWELL_WATCH_CRON = "*/30 * * * *";

export const ripcatSwellWatchWorkflow = defineWorkflow({
  id: "ripcat-southern-california-swell-watch",
  trigger: {
    type: "schedule",
    cron: RIPCAT_SWELL_WATCH_CRON,
  },
  steps: {
    monitor: action({
      handler: RIPCAT_SWELL_WATCH_HANDLER,
      effect: { requires: ["process:spawn"] },
      timeout: 10 * 60 * 1_000,
    }),
  },
});
