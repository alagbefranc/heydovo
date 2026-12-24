import { ALL_EVENTS, EVENTS } from "@heydovo/contracts";
import { describe, expect, it, vi } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import worker from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { misplaced } from "../src/lanes";
import { consume, DELIVERIES, RetryBefore } from "../src/queue";
import type { Outcome } from "../src/queue";
import { envelope, MINUTE, setup, START } from "./helpers";

/**
 * The inbox (D-057, D-058): what is taken from it, what each message is told, and what is logged.
 * Nobody watches the dead-letter queue yet, so whatever goes there is also an error in the log.
 */

const INBOX = "heydovo-local-notification-service";

const message = (body: unknown, attempts = 1) => {
  const calls: string[] = [];
  return {
    calls,
    body,
    attempts,
    ack: () => void calls.push("ack"),
    retry: (options?: { delaySeconds?: number }) =>
      void calls.push(`retry:${String(options?.delaySeconds ?? "default")}`),
  };
};

function logged() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    service: "notification-service",
    correlationId: uuidv7(),
    sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { log, lines };
}

const toUs = ALL_EVENTS.filter((def) => def.consumers.includes("notification-service"));
const LANES = {
  "auth-security-service": `${INBOX}-from-auth-security`,
  "wallet-payments-service": `${INBOX}-from-wallet`,
} as Record<string, string>;
const laneFor = (def: { producers: readonly string[] }) =>
  def.producers.length === 1 ? LANES[def.producers[0] ?? ""] : undefined;

describe("what this service's queues may carry (D-058)", () => {
  it("an event only auth-security or the wallet sends is refused on the ordinary inbox, whatever it is", () => {
    const laneOnly = toUs.filter((def) => laneFor(def) !== undefined);
    expect(laneOnly.map((def) => def.type)).toEqual(
      expect.arrayContaining(["pin.reset", "pin.set", "refund.issued", "payout.sent"]),
    );
    for (const def of laneOnly) {
      expect(misplaced(INBOX, { type: def.type }), def.type).toBe("wrong_queue");
      expect(misplaced(laneFor(def) ?? "", { type: def.type }), def.type).toBeUndefined();
    }
  });

  it("every other event sent here is taken from the inbox, and never from a lane", () => {
    const ordinary = toUs.filter((def) => laneFor(def) === undefined);
    expect(ordinary.map((def) => def.type)).toEqual(
      expect.arrayContaining(["order.confirmed", "user.closed", "consent.changed"]),
    );
    for (const def of ordinary) {
      expect(misplaced(INBOX, { type: def.type }), def.type).toBeUndefined();
      expect(misplaced(`${INBOX}-from-wallet`, { type: def.type }), def.type).toBe("wrong_queue");
    }
  });

  it("an event the contract does not send here, an unknown type or no type is not ours", () => {
    const elsewhere = ALL_EVENTS.find(
      (def) => !def.consumers.includes("notification-service") && laneFor(def) === undefined,
    );
    expect(elsewhere).toBeDefined();
    for (const body of [{ type: elsewhere?.type }, { type: "no.such" }, { type: 7 }, null, "x"]) {
      expect(misplaced(INBOX, body)).toBe("not_sent_here");
    }
  });
});

describe("what each message is told", () => {
  it("handled, a duplicate, too old or not acted on: acknowledged, never retried", async () => {
    const { log } = logged();
    for (const outcome of ["processed", "duplicate", "stale", "ignored"] as const) {
      const one = message({ type: "order.accepted" });
      await consume(() => Promise.resolve<Outcome>(outcome), [one], log);
      expect(one.calls, outcome).toEqual(["ack"]);
    }
  });

  it("refused (malformed, wrong queue, not sent here): retried at once into the dead-letter queue, each time an error that names no content", async () => {
    const { log, lines } = logged();
    const bad = message({ type: "order.confirmed", id: "+12045550101", secret: "Garri" }, 3);
    await consume(() => Promise.resolve<Outcome>("invalid"), [bad], log);
    const lane = message({ type: "pin.reset" });
    await consume(() => Promise.resolve<Outcome>("wrong_queue"), [lane], log);
    const other = message({ type: "Garri" });
    await consume(() => Promise.resolve<Outcome>("not_sent_here"), [other], log);
    expect([bad.calls, lane.calls, other.calls]).toEqual([["retry:0"], ["retry:0"], ["retry:0"]]);
    expect(lines).toEqual([
      expect.objectContaining({
        level: "error",
        message: "event_invalid",
        type: "order.confirmed",
        attempts: 3,
      }),
      expect.objectContaining({
        level: "error",
        message: "event_on_wrong_queue",
        type: "pin.reset",
      }),
      expect.objectContaining({ level: "error", message: "event_not_sent_here" }),
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/Garri|2045550101/);
  });

  it("a failure is retried later and later, at most an hour, and logged with codes only", async () => {
    const { log, lines } = logged();
    const id = uuidv7();
    const tries = [1, 2, 3, 4, 9].map((n) => message({ type: "order.confirmed", id }, n));
    const down = Object.assign(new Error("no route to 10.0.0.1"), { code: "08006" });
    await consume(() => Promise.reject(down), tries, log);
    expect(tries.map((m) => m.calls)).toEqual([
      ["retry:30"],
      ["retry:150"],
      ["retry:750"],
      ["retry:3600"],
      ["retry:3600"],
    ]);
    expect(lines[0]).toMatchObject({
      level: "error",
      message: "event_failed",
      type: "order.confirmed",
      eventId: id,
      attempts: 1,
      errorType: "Error",
      sqlState: "08006",
    });
    expect(JSON.stringify(lines)).not.toContain("10.0.0.1");
  });

  it("one message's failure never stops the others in its batch", async () => {
    const { log } = logged();
    const failing = message("throw");
    const next = message("processed");
    await consume(
      (body) =>
        body === "throw" ? Promise.reject(new Error("down")) : Promise.resolve("processed"),
      [failing, next],
      log,
    );
    expect([failing.calls, next.calls]).toEqual([["retry:30"], ["ack"]]);
  });

  it("busy (another delivery holds the same work): retried just after its claim runs out, however often it was tried", async () => {
    const { log, lines } = logged();
    const tries = [1, 2, 4].map((n) => message({ type: "order.confirmed" }, n));
    await consume(() => Promise.resolve<Outcome>("busy"), tries, log);
    expect(tries.map((m) => m.calls)).toEqual([["retry:65"], ["retry:65"], ["retry:65"]]);
    expect(lines).toEqual(
      tries.map(() => expect.objectContaining({ level: "info", message: "event_busy" }) as unknown),
    );
  });

  it("a failure that only matters until a moment: its tries are spread up to it, never after it", async () => {
    const { log, lines } = logged();
    /** When each delivery comes (seconds), if every one before it failed. */
    const deliveries = async (seconds: number) => {
      const at = [0];
      for (let n = 1; n < DELIVERIES; n++) {
        const one = message({ type: "order.confirmed" }, n);
        const down = Object.assign(new TypeError("no route to 10.0.0.1"), { code: "08006" });
        const now = START + (at.at(-1) ?? 0) * 1000;
        const failed = () => Promise.reject(new RetryBefore(START + seconds * 1000, down));
        await consume(failed, [one], log, () => now);
        at.push((at.at(-1) ?? 0) + Number(one.calls[0]?.replace("retry:", "")));
      }
      return at;
    };
    // The default accept time: the last try leaves a minute, no gap is over 3.5 minutes.
    expect(await deliveries(600)).toEqual([0, 30, 172, 332, 533]);
    for (const seconds of [60, 120, 300, 1800, 3600]) {
      const at = await deliveries(seconds);
      expect(at.at(-1), String(seconds)).toBeLessThan(seconds);
      expect(at.at(-1), String(seconds)).toBeGreaterThan(seconds * 0.65);
    }
    // Over already: at once, where it is found too old.
    expect(await deliveries(-1)).toEqual([0, 0, 0, 0, 0]);
    // The log names the failure itself.
    expect(lines[0]).toMatchObject({
      message: "event_failed",
      errorType: "TypeError",
      sqlState: "08006",
    });
  });

  it("too old: a note the first time; an error once it was tried before, for then we were late", async () => {
    const { log, lines } = logged();
    const stale = () => Promise.resolve<Outcome>("stale");
    await consume(stale, [message({ type: "order.confirmed" })], log);
    await consume(stale, [message({ type: "order.confirmed" }, 2)], log);
    expect(lines).toEqual([
      expect.objectContaining({ level: "info", message: "event_stale", type: "order.confirmed" }),
      expect.objectContaining({ level: "error", message: "event_stale_after_retry" }),
    ]);
  });

  it("not acted on: noted by type", async () => {
    const { log, lines } = logged();
    await consume(
      () => Promise.resolve<Outcome>("ignored"),
      [message({ type: "vendor.updated" })],
      log,
    );
    expect(lines).toEqual([
      expect.objectContaining({
        level: "info",
        message: "event_not_acted_on",
        type: "vendor.updated",
      }),
    ]);
  });

  it("answers whether anything changed, so the outbox is not read for nothing", async () => {
    const { log } = logged();
    const run = (...outcomes: Outcome[]) =>
      consume(
        (body) => Promise.resolve(body as Outcome),
        outcomes.map((o) => message(o)),
        log,
      );
    await expect(run("ignored", "duplicate", "stale", "invalid")).resolves.toBe(false);
    await expect(run("ignored", "processed")).resolves.toBe(true);
  });
});

describe("the Worker's queue handler", () => {
  const batchOf = (queue: string, ...messages: ReturnType<typeof message>[]) =>
    ({ queue, messages }) as never;
  const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as never;
  const quiet = async (work: () => Promise<void>) => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await work();
    } finally {
      vi.restoreAllMocks();
    }
    return lines.join("\n");
  };

  it("a lane-only event on the ordinary inbox is refused before anything is read", async () => {
    const forged = message(envelope(EVENTS["pin.reset"], { userId: uuidv7() }));
    const lines = await quiet(() => worker.queue(batchOf(INBOX, forged), {} as never, ctx));
    expect(forged.calls).toEqual(["retry:0"]);
    expect(lines).toContain('"event_on_wrong_queue"');
  });

  it("a Worker whose configuration is wrong keeps its messages for later, not its five tries in a second", async () => {
    const event = message(
      envelope(EVENTS["order.accepted"], { orderId: uuidv7(), ref: "D4821", vendorId: uuidv7() }),
    );
    const lines = await quiet(() =>
      worker.queue(batchOf(INBOX, event), { SERVICE_NAME: "notification-service" } as never, ctx),
    );
    expect(event.calls).toEqual(["retry:30"]);
    expect(lines).toContain('"event_failed"');
  });

  it("wrangler.jsonc binds the inbox with its dead-letter queue, local and staging, and no lane", () => {
    for (const env of ["local", "staging"]) {
      expect(wranglerJsonc).toContain(`"queue": "heydovo-${env}-notification-service"`);
      expect(wranglerJsonc).toContain(
        `"dead_letter_queue": "heydovo-${env}-notification-service-dlq"`,
      );
    }
    expect(wranglerJsonc.split(`"max_retries": ${String(DELIVERIES - 1)}`).length - 1).toBe(2);
    expect(wranglerJsonc.split('"max_concurrency": 2').length - 1).toBe(2);
    expect(wranglerJsonc).not.toContain("notification-service-from-");
  });
});

/** The new-order alert through an outage: src/queue.ts and src/events.ts, on the unit tests' clock. */
describe("a new-order alert while auth-security, vendor-service or the database is down", () => {
  const LOCATION = uuidv7();

  /** Delivers one order.confirmed as the queue would, the peer down for the first `outage` ms. */
  async function through(outage: number) {
    const t = setup();
    t.recipients.set(LOCATION, [{ staffId: uuidv7(), role: "owner", phoneE164: "+12045550101" }]);
    const orderId = uuidv7();
    const event = envelope(EVENTS["order.confirmed"], {
      orderId,
      ref: "D4821",
      userId: uuidv7(),
      vendorId: uuidv7(),
      locationId: LOCATION,
      fulfilment: "pickup",
      totals: {
        itemsSubtotalCents: 2500,
        itemsTaxCents: 0,
        feesTaxCents: 33,
        taxCents: 33,
        deliveryFeeCents: 0,
        serviceFeeCents: 250,
        totalCents: 2783,
      },
      acceptDeadline: new Date(START + 10 * MINUTE).toISOString(),
    });
    const { log } = logged();
    for (let n = 1; n <= DELIVERIES; n++) {
      t.control.tokensFail = t.now() - START < outage;
      const one = message(event, n);
      await consume((body, attempts) => t.h.handleEvent(body, attempts), [one], log, t.now);
      if (one.calls[0] === "ack") break;
      t.advance(Number(one.calls[0]?.replace("retry:", "")) * 1000);
    }
    const texts = t.state().events.filter((e) => e.type === "message.send").length;
    const unseen = t.lines.filter((l) => l.includes('"new_order_unseen"'));
    return { texts, unseen, orderId };
  }

  it("over within the accept time: the alert goes out once, in time", async () => {
    for (const minutes of [0, 1, 3, 5.5, 8]) {
      const { texts, unseen } = await through(minutes * MINUTE);
      expect({ texts, unseen }, String(minutes)).toEqual({ texts: 1, unseen: [] });
    }
  });

  it("longer than the accept time: nobody is texted, and one warning names the order", async () => {
    const { texts, unseen, orderId } = await through(60 * MINUTE);
    expect(texts).toBe(0);
    expect(unseen).toHaveLength(1);
    expect(unseen[0]).toContain(orderId);
  });
});
