import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker from "../src/index";

/** The deployed Worker's minute cron: the sweep on the Postgres store, every minute. */
describe("the cron", () => {
  it("runs the sweep on the store; with the database unreachable it logs and returns", async () => {
    // No database listens at wrangler.jsonc's local address in this run (test/pg has a real one).
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const controller = { cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => undefined };
    await expect(worker.scheduled(controller, env)).resolves.toBeUndefined();
    expect(logs.mock.calls.flat().join("\n")).toContain("sweep failed");
    logs.mockRestore();
  });
});
