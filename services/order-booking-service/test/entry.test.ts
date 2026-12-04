import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import worker from "../src/index";

/** The deployed Worker's minute cron while the Postgres store is a stand-in. */
describe("the cron before the store exists", () => {
  it("returns quietly every minute instead of throwing", async () => {
    const controller = { cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => undefined };
    const run = () => worker.scheduled(controller, env);
    await expect(run()).resolves.toBeUndefined();
    await expect(run()).resolves.toBeUndefined();
  });
});
