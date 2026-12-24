import { messagingGatewayEvents, render, TEMPLATES } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import { beforeEach, describe, expect, it } from "vitest";

import { DAY_COUNT_SQL } from "../src/db";
import { EVENT_KEY_PREFIX, LIMITS } from "../src/limits";
import { handleSend, MAX_ATTEMPTS } from "../src/outbound";
import type { SendDeps } from "../src/outbound";
import type { Sender, SendOutcome } from "../src/telnyx-send";
import { FAKE_OPT_OUT_HASH_KEY } from "./fake-keys";
import { capturedLogger, memoryStore, NOW, NUMBER, OUR_NUMBER } from "./helpers";
import type { MemoryStore, OutboundRecord } from "./helpers";

/**
 * The last line against a loop: one number gets at most 200 of Dovo's answers in 24 hours. What
 * protects a person or money is never stopped, so nobody can use up a victim's texts for them.
 */
const HOUR = 3600 * 1000;
const LINK = "https://heydovo.com/l/abcdefghijABCDEFGHIJ0123456789_-abcdefghijk";
const OTHER = "+12045550188";
/** How agent-orchestrator keys a turn's reply, and an update about an order or a payment. */
const turnKey = (n: number) => `ao-${n.toString(16).padStart(40, "0")}:out0`;
const eventKey = (n: number) =>
  `ao-ev-00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}:out0`;

let store: MemoryStore;
let now: number;
let sent: string[];
let answers: SendOutcome[];
let lines: string[];

beforeEach(() => {
  store = memoryStore();
  now = NOW;
  sent = [];
  answers = [];
  lines = [];
});

const deps = (): SendDeps => {
  const captured = capturedLogger();
  lines = captured.lines;
  const take = (text: string) => {
    sent.push(text);
    return Promise.resolve<SendOutcome>(
      answers.shift() ?? { ok: true, providerMessageId: `tx-${sent.length}`, channel: "sms" },
    );
  };
  const sender: Sender = {
    sms: (m) => take(m.text),
    rcs: (m) => take(m.text),
    whatsapp: (m) => take(m.text),
    whatsappTemplate: () => take("template"),
  };
  return {
    store,
    now: () => now,
    log: captured.logger,
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    sender,
    templates: {},
    ownNumbers: [OUR_NUMBER],
  };
};

let n = 0;
/** `count` texts already recorded for a number, `ago` ms before now. */
function already(count: number, over: Partial<OutboundRecord> = {}, ago = HOUR) {
  for (let i = 0; i < count; i += 1) {
    n += 1;
    store.outbound.push({
      id: `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`,
      idempotencyKey: turnKey(1_000_000 + n),
      toE164: NUMBER,
      priority: "normal",
      textRedacted: "masked",
      createdAt: new Date(now - ago),
      status: "sent",
      ...over,
    });
  }
}

function message(data: Record<string, unknown> = {}, key?: string) {
  n += 1;
  return buildEnvelope(
    messagingGatewayEvents["message.send"],
    {
      data: { toE164: NUMBER, text: "What can I get you?", priority: "normal", ...data } as never,
      correlationId: "00000000-0000-7000-8000-000000000001",
      idempotencyKey: key ?? turnKey(n),
      actor: { kind: "agent" },
    },
    () => now,
  );
}
const send = (data?: Record<string, unknown>, key?: string) =>
  handleSend(deps(), message(data, key), 1);
const last = () => store.outbound.at(-1);

describe("200 answers to one number in 24 hours, then no more", () => {
  it("the 200th goes out; the 201st is recorded failed, told once and never retried", async () => {
    already(LIMITS.repliesPerNumberPerDay - 1);
    expect(await send()).toBe("ack");
    expect(last()?.status).toBe("sent");
    const event = message();
    expect(await handleSend(deps(), event, 1)).toBe("ack");
    expect(sent).toHaveLength(1);
    expect(last()).toMatchObject({ status: "failed", error: "rate_limited" });
    expect(lines.join("\n")).toContain('"reason":"daily_limit"');
    // A redelivery finds it finished: nothing sent, nothing told again.
    expect(await handleSend(deps(), event, 2)).toBe("ack");
    expect(sent).toHaveLength(1);
    const failed = store.events.filter((e) => e.type === "message.failed");
    expect(failed.map((e) => e.data)).toEqual([{ messageId: event.id, error: "rate_limited" }]);
    expect(failed.every((e) => parseEvent(messagingGatewayEvents["message.failed"], e).ok)).toBe(
      true,
    );
    expect(lines.join("\n")).not.toMatch(/5550123|What can I/);
  });

  it("whatever the channel the answers went on, and low priority too", async () => {
    already(100, { channelDelivered: "imessage" });
    already(100, { channelDelivered: "whatsapp" });
    expect(await send({ priority: "low" })).toBe("ack");
    expect(last()?.error).toBe("rate_limited");
    expect(sent).toEqual([]);
  });

  it("counts 24 hours back from now, and each number on its own", async () => {
    already(LIMITS.repliesPerNumberPerDay, {}, 24 * HOUR);
    already(LIMITS.repliesPerNumberPerDay, { toE164: OTHER });
    await send();
    expect(last()?.status).toBe("sent");
    // 23 hours old is still the same day.
    store.outbound = [];
    already(LIMITS.repliesPerNumberPerDay, {}, 23 * HOUR);
    await send();
    expect(last()?.error).toBe("rate_limited");
  });

  it("what was stopped or refused does not count, so a number is answered again as it ages out", async () => {
    already(LIMITS.repliesPerNumberPerDay - 1);
    already(500, { status: "failed", error: "rate_limited" });
    already(500, { status: "refused", error: "opted_out" });
    await send();
    expect(last()?.status).toBe("sent");
  });

  it("a text waiting for its retry counts itself once and still goes out", async () => {
    already(LIMITS.repliesPerNumberPerDay - 1);
    answers = [{ ok: false, code: "http_503", transient: true }];
    const event = message();
    expect(await handleSend(deps(), event, 1)).toBe("retry");
    expect(await handleSend(deps(), event, MAX_ATTEMPTS)).toBe("ack");
    expect(last()?.status).toBe("sent");
  });
});

describe("what protects a person or money is never stopped, and never uses up the answers", () => {
  beforeEach(() => {
    already(LIMITS.repliesPerNumberPerDay + 300);
  });

  it.each([
    ["a vendor or security alert (high priority)", { priority: "high" }, undefined],
    ["an update about an order, a payment or the PIN, whatever the answers", {}, eventKey(1)],
    ["a secure link on a button", { linkButton: { label: "Open", url: LINK } }, undefined],
    ["a secure link in the text", { text: `Reset your PIN: ${LINK}` }, undefined],
  ])("%s", async (_name, data, key) => {
    await send(data, key);
    expect(last()?.status).toBe("sent");
    expect(sent).toHaveLength(1);
  });

  it("a page on our site, or another site's /l/ path, is not a secure link", async () => {
    await send({ text: "See https://heydovo.com/stop" });
    await send({ text: `See https://example.com/l/${"a".repeat(43)}` });
    await send({ text: `See https://notheydovo.com/l/${"a".repeat(43)}` });
    expect(sent).toEqual([]);
  });

  it("a high-priority text or an update does not count toward the 200", async () => {
    store.outbound = [];
    already(300, { priority: "high" });
    for (let i = 0; i < 300; i += 1) already(1, { idempotencyKey: eventKey(5000 + i) });
    await send();
    expect(last()?.status).toBe("sent");
  });
});

describe("updates about an order, a payment or the PIN have a stop of their own", () => {
  const updates = (count: number, ago = HOUR) => {
    for (let i = 0; i < count; i += 1) already(1, { idempotencyKey: eventKey(9000 + i) }, ago);
  };

  it("an event that repeats for ever stops at 200 in 24 hours, a secure link in it or not", async () => {
    updates(LIMITS.updatesPerNumberPerDay - 1);
    await send({}, eventKey(1));
    expect(last()?.status).toBe("sent");
    await send({}, eventKey(2));
    expect(last()).toMatchObject({ status: "failed", error: "rate_limited" });
    await send({ linkButton: { label: "Pay", url: LINK } }, eventKey(3));
    expect(last()?.error).toBe("rate_limited");
    expect(sent).toHaveLength(1);
  });

  it("answers go on after it, and it ages out", async () => {
    updates(LIMITS.updatesPerNumberPerDay);
    await send();
    expect(last()?.status).toBe("sent");
    now += 24 * HOUR;
    await send({}, eventKey(1));
    expect(last()?.status).toBe("sent");
  });
});

describe("the safety text (gas, fire, electrical, carbon monoxide)", () => {
  const safety = (hazard: "gas" | "fire" | "electrical" | "carbon_monoxide", locale: "en" | "fr") =>
    render(TEMPLATES["emergency.safety_first"], locale, { hazard }).text;

  it("still goes out after the 200, in both languages", async () => {
    already(LIMITS.repliesPerNumberPerDay + 1);
    for (const hazard of ["gas", "fire", "electrical", "carbon_monoxide"] as const) {
      await send({ text: safety(hazard, "en") });
      await send({ text: safety(hazard, "fr") });
    }
    expect(sent).toHaveLength(8);
  });

  it("has its own ceiling, so writing 'gas' over and over cannot flood a number either", async () => {
    already(LIMITS.repliesPerNumberPerDay + LIMITS.safetyTextsPastTheDay - 1);
    await send({ text: safety("gas", "en") });
    expect(last()?.status).toBe("sent");
    await send({ text: safety("gas", "en") });
    expect(last()?.error).toBe("rate_limited");
    expect(sent).toHaveLength(1);
  });

  it("a text that only quotes it is an ordinary answer", async () => {
    already(LIMITS.repliesPerNumberPerDay);
    await send({ text: `${safety("gas", "en")} Also, your order` });
    expect(sent).toEqual([]);
  });
});

it("the count in SQL tells updates apart by the same key as the rule in code", () => {
  expect(DAY_COUNT_SQL).toContain(`(idempotency_key like '${EVENT_KEY_PREFIX}%') = $3`);
});
