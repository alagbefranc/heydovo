import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import type { InboundRow } from "../src/store";
import { MEDIA_SWEEP_AFTER_MS, sweepMedia } from "../src/webhook";
import { capturedLogger, memoryStore, NOW, NUMBER } from "./helpers";
import type { MemoryStore } from "./helpers";

/** One bad row must not stop the others, nor the minute's outbox run (audit L1). */

let store: MemoryStore;
let lines: string[];
let log: ReturnType<typeof capturedLogger>["logger"];

beforeEach(() => {
  store = memoryStore();
  ({ lines, logger: log } = capturedLogger());
});

/** A photo message whose copy never finished, stored `n` ms before the sweep's cutoff. */
async function pending(providerMessageId: string, over: Partial<InboundRow> = {}, n = 1000) {
  await store.tx((tx) =>
    tx.insertInbound({
      id: crypto.randomUUID(),
      providerMessageId,
      fromE164: NUMBER,
      channel: "sms",
      type: "media",
      textRedacted: "zebra-umbrella",
      redactionKinds: [],
      mediaKeys: [],
      mediaPending: true,
      receivedAt: new Date(NOW - MEDIA_SWEEP_AFTER_MS - n),
      ...over,
    }),
  );
}

const sweep = () => sweepMedia({ store, now: () => NOW, log });
const published = () => store.events.map((e) => e.data["providerMessageId"]);
const stillPending = () =>
  store.inbound.filter((r) => r.mediaPending).map((r) => r.providerMessageId);

describe("the photo sweep: one row at a time", () => {
  it("a row whose event can never be written is given up, and the others are published", async () => {
    // Not a kind the contract knows: its message.received can never be built.
    await pending("tx-bad", { redactionKinds: ["not_a_kind"] }, 2000);
    await pending("tx-good");
    expect(await sweep()).toBe(1);
    expect(published()).toEqual(["tx-good"]);
    // Settled without an event: it is not tried again every minute, and erasure can delete it.
    expect(stillPending()).toEqual([]);
    expect(lines.join("\n")).toContain('"media_sweep_given_up"');
    expect(await sweep()).toBe(0);
    expect(published()).toEqual(["tx-good"]);
  });

  it("a database failure on one row leaves it for the next minute and goes on with the others", async () => {
    await pending("tx-1", {}, 3000);
    await pending("tx-2", {}, 2000);
    const tx = store.tx.bind(store);
    let calls = 0;
    store.tx = (work) => {
      calls += 1;
      // The list, then tx-1's own transaction: that one is lost.
      if (calls === 2) return Promise.reject(Object.assign(new Error("down"), { code: "08006" }));
      return tx(work);
    };
    expect(await sweep()).toBe(1);
    expect(published()).toEqual(["tx-2"]);
    expect(stillPending()).toEqual(["tx-1"]);
    expect(await sweep()).toBe(1);
    expect(published()).toEqual(["tx-2", "tx-1"]);
  });

  it("logs counts and codes only, never the number or the words", async () => {
    await pending("tx-bad", { redactionKinds: ["not_a_kind"] });
    await sweep();
    expect(lines.join("\n")).not.toContain(NUMBER.slice(2));
    expect(lines.join("\n")).not.toContain("zebra");
  });
});

describe("the minute job", () => {
  afterEach(() => vi.restoreAllMocks());

  it("tries every step, the outbox publisher included, whatever the earlier ones did", async () => {
    const out: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((line: unknown) => out.push(String(line)));
    }
    // No database in unit tests: every step fails. A minute past the five: no drift check.
    await worker.scheduled(
      { scheduledTime: Date.UTC(2026, 11, 3, 12, 1), cron: "* * * * *", noRetry: () => undefined },
      env,
    );
    const failed = out
      .filter((line) => line.includes('"sweep_failed"'))
      .map((line) => (JSON.parse(line) as { step?: string }).step);
    expect(failed).toEqual(["sends", "photos", "outbox"]);
    expect(out.join("\n")).not.toContain('"watch_failed"');
  });

  it("every 5 minutes it also runs the runaway watch, whatever the sweeps did", async () => {
    const out: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((line: unknown) => out.push(String(line)));
    }
    await worker.scheduled(
      { scheduledTime: Date.UTC(2026, 11, 3, 12, 5), cron: "* * * * *", noRetry: () => undefined },
      env,
    );
    const failed = out
      .filter((line) => line.includes('"watch_failed"'))
      .map((line) => (JSON.parse(line) as { part?: string }).part);
    expect(failed).toEqual(["sends", "model", "budget"]);
  });
});
