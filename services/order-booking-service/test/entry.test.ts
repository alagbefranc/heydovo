import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker, { AdminApi, AgentApi, McpApi, SecurePagesApi, WebApi } from "../src/index";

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

/** markSummaryShown is the agent's code's alone (D-128 item 2): never on Meta Muse's door. */
describe("the entrypoints", () => {
  it("markSummaryShown is on AgentApi only", () => {
    expect(typeof AgentApi.prototype.markSummaryShown).toBe("function");
    for (const door of [McpApi, AdminApi, WebApi]) {
      expect("markSummaryShown" in door.prototype).toBe(false);
    }
  });

  it("updateBookingStatus is on the vendor doors only: AgentApi (text) and WebApi (portal)", () => {
    for (const door of [AgentApi, WebApi]) {
      expect(typeof door.prototype.updateBookingStatus).toBe("function");
    }
    for (const door of [McpApi, AdminApi, SecurePagesApi]) {
      expect("updateBookingStatus" in door.prototype).toBe(false);
    }
  });

  it("the final price (order-booking C): the pro's on the vendor doors, the link on AgentApi, the page's on SecurePagesApi", () => {
    for (const door of [AgentApi, WebApi]) {
      expect(typeof door.prototype.submitFinalQuote).toBe("function");
    }
    for (const door of [McpApi, AdminApi, SecurePagesApi]) {
      expect("submitFinalQuote" in door.prototype).toBe(false);
    }
    expect(typeof AgentApi.prototype.getFinalQuoteLink).toBe("function");
    for (const door of [McpApi, AdminApi, WebApi, SecurePagesApi]) {
      expect("getFinalQuoteLink" in door.prototype).toBe(false);
    }
    for (const m of ["getFinalQuote", "answerFinalQuote"] as const) {
      expect(typeof SecurePagesApi.prototype[m]).toBe("function");
      for (const door of [AgentApi, McpApi, AdminApi, WebApi]) {
        expect(m in door.prototype).toBe(false);
      }
    }
  });

  it("getTrackLink is on AgentApi only (D-153: callers agent-orchestrator)", () => {
    expect(typeof AgentApi.prototype.getTrackLink).toBe("function");
    for (const door of [McpApi, AdminApi, WebApi, SecurePagesApi]) {
      expect("getTrackLink" in door.prototype).toBe(false);
    }
  });
});
