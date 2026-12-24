import { describe, expect, it } from "vitest";

import { everyMinute } from "../src/cron";
import type { MinuteJobs } from "../src/cron";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";

/**
 * The every-minute cron's own jobs (src/index.ts `scheduled` calls `everyMinute`): the link sweep
 * (D-152) and the lapse alert (D-165), each on its own, the alert's minute the cron's scheduled
 * time (review L1: never the clock once the sweep is done), a failed alert an error for ops (M2).
 */

const SCHEDULED = Date.parse("2026-12-10T12:00:00.000Z");

function logs() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    service: "wallet-payments-service",
    correlationId: uuidv7(),
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  return { lines, log };
}

describe("the every-minute jobs", () => {
  it("the sweep and the alert are given the cron's scheduled time, however long the sweep took", async () => {
    const seen: number[] = [];
    const jobs: MinuteJobs = {
      sweepLinks: (_correlationId, at) => {
        seen.push(at);
        return new Promise((resolve) => setTimeout(resolve, 20));
      },
      alertLapsingHolds: (_correlationId, at) => {
        seen.push(at);
        return Promise.resolve(0);
      },
    };
    const { log } = logs();
    await everyMinute(() => jobs, SCHEDULED, uuidv7(), log);
    expect(seen).toEqual([SCHEDULED, SCHEDULED]);
  });

  it("a failed sweep is a warning and the alert still runs; a failed alert is an error for ops; neither throws", async () => {
    const order: string[] = [];
    const jobs: MinuteJobs = {
      sweepLinks: () => {
        order.push("sweep");
        return Promise.reject(new Error("database down"));
      },
      alertLapsingHolds: () => {
        order.push("alert");
        return Promise.reject(new TypeError("database down"));
      },
    };
    const { lines, log } = logs();
    await expect(everyMinute(() => jobs, SCHEDULED, uuidv7(), log)).resolves.toBeUndefined();
    expect(order).toEqual(["sweep", "alert"]);
    expect(lines.map((l) => [l["message"], l["level"], l["errorType"]])).toEqual([
      ["link_sweep_failed", "warn", "Error"],
      ["lapse_alert_failed", "error", "TypeError"],
    ]);
  });

  it("jobs that cannot even be built (a configuration missing) are logged the same way, never thrown", async () => {
    const { lines, log } = logs();
    await everyMinute(
      () => {
        throw new Error("STRIPE_SECRET_KEY missing");
      },
      SCHEDULED,
      uuidv7(),
      log,
    );
    expect(lines.map((l) => [l["message"], l["level"]])).toEqual([
      ["link_sweep_failed", "warn"],
      ["lapse_alert_failed", "error"],
    ]);
  });
});
