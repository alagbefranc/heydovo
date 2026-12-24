import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import { beforeEach, describe, expect, it } from "vitest";

import { maskOutbound } from "../src/mask-outbound";
import { handleSend, MAX_ATTEMPTS, route } from "../src/outbound";
import type { SendDeps } from "../src/outbound";
import type { Outgoing, Sender, SendOutcome, WhatsAppTemplate } from "../src/telnyx-send";
import { phoneHash } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY } from "./fake-keys";
import { capturedLogger, memoryStore, NOW, NUMBER, OUR_NUMBER } from "./helpers";
import type { MemoryStore } from "./helpers";

const HOUR = 3600 * 1000;
const LINK = "https://heydovo.com/l/abcdefghijABCDEFGHIJ0123456789_-abcdefghijk";

interface Call {
  kind: "sms" | "rcs" | "whatsapp" | "template";
  message?: Outgoing;
  template?: WhatsAppTemplate;
}

/** A Telnyx stand-in: records each call and answers from a queue (default: accepted). */
function fakeSender(answers: Partial<Record<Call["kind"], SendOutcome[]>> = {}) {
  const calls: Call[] = [];
  let n = 0;
  const answer = (kind: Call["kind"], channel: "sms" | "rcs" | "whatsapp"): SendOutcome => {
    n += 1;
    return (
      answers[kind]?.shift() ?? {
        ok: true,
        providerMessageId: `00000000-0000-4000-8000-0000000a${n.toString(16).padStart(4, "0")}`,
        channel,
      }
    );
  };
  const sender: Sender = {
    sms: (message) => {
      calls.push({ kind: "sms", message });
      return Promise.resolve(answer("sms", "sms"));
    },
    rcs: (message) => {
      calls.push({ kind: "rcs", message });
      return Promise.resolve(answer("rcs", "rcs"));
    },
    whatsapp: (message) => {
      calls.push({ kind: "whatsapp", message });
      return Promise.resolve(answer("whatsapp", "whatsapp"));
    },
    whatsappTemplate: (_to, template) => {
      calls.push({ kind: "template", template });
      return Promise.resolve(answer("template", "whatsapp"));
    },
  };
  return { sender, calls };
}

let store: MemoryStore;
let lines: string[];
let fake: ReturnType<typeof fakeSender>;
let now: number;

const deps = (): SendDeps => {
  const captured = capturedLogger();
  lines = captured.lines;
  return {
    store,
    now: () => now,
    log: captured.logger,
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    sender: fake.sender,
    ownNumbers: [OUR_NUMBER],
    templates: {
      "order.ready_pickup": {
        en: { name: "order_ready_pickup", vars: ["storeName", "totalCents"] },
        fr: { name: "order_ready_pickup", vars: ["storeName", "totalCents"] },
      },
    },
  };
};

beforeEach(() => {
  store = memoryStore();
  fake = fakeSender();
  now = NOW;
});

let keyCounter = 0;
function sendEvent(data: Record<string, unknown> = {}, key?: string) {
  keyCounter += 1;
  return buildEnvelope(
    messagingGatewayEvents["message.send"],
    {
      data: { toE164: NUMBER, text: "Your order is ready.", priority: "normal", ...data } as never,
      correlationId: "00000000-0000-7000-8000-000000000001",
      idempotencyKey: key ?? `send-key-${String(keyCounter).padStart(4, "0")}`,
      actor: { kind: "system" },
    },
    () => now,
  );
}

const failed = () =>
  store.events.filter((e) => e.type === "message.failed").map((e) => e.data["error"]);

function checkContracts(): void {
  for (const event of store.events) {
    const def = (messagingGatewayEvents as Record<string, EventDef | undefined>)[event.type];
    expect(def && parseEvent(def, event).ok, event.type).toBe(true);
  }
}

async function wrote(channel: "sms" | "rcs" | "whatsapp", at: number) {
  await store.tx((tx) => tx.touchContact(NUMBER, channel, new Date(at)));
}

describe("the routing rule (CLAUDE.md)", () => {
  const T = {};
  it("no record: RCS with SMS fallback", () => {
    expect(route({}, undefined, NOW, T)).toEqual({ requested: "rcs", steps: [{ kind: "text" }] });
  });

  it("replies on the channel the number last wrote from", () => {
    const contact = { lastInboundChannel: "sms" as const, lastInboundAt: new Date(NOW) };
    expect(route({}, contact, NOW, T).requested).toBe("sms");
    expect(route({ channel: "rcs" }, contact, NOW, T).requested).toBe("rcs");
  });

  it("WhatsApp inside the window; exactly 24 h is closed", () => {
    const contact = {
      lastInboundChannel: "whatsapp" as const,
      lastInboundAt: new Date(NOW),
      whatsappWindowExpiresAt: new Date(NOW + 24 * HOUR),
    };
    expect(route({}, contact, NOW + 24 * HOUR - 1, T).steps[0]).toEqual({ kind: "whatsapp" });
    expect(route({}, contact, NOW + 24 * HOUR, T).steps).toEqual([{ kind: "text" }]);
  });

  it("outside the window: an approved template with every variable, else RCS/SMS", () => {
    const contact = {
      lastInboundChannel: "whatsapp" as const,
      lastInboundAt: new Date(NOW - 48 * HOUR),
      whatsappWindowExpiresAt: new Date(NOW - 24 * HOUR),
    };
    const templates = deps().templates;
    const data = {
      templateKey: "order.ready_pickup",
      templateVars: { storeName: "Épicerie", totalCents: 128449 },
      locale: "fr" as const,
    };
    const routed = route(data, contact, NOW, templates);
    expect(routed.steps).toEqual([
      {
        kind: "template",
        template: {
          name: "order_ready_pickup",
          language: "fr",
          params: ["Épicerie", "1 284,49 $"],
        },
      },
      { kind: "text" },
    ]);
    // A missing variable, an unknown key or a missing language: no template.
    const missing = { ...data, templateVars: { storeName: "x" } };
    expect(route(missing, contact, NOW, templates).steps).toEqual([{ kind: "text" }]);
    const unknown = { ...data, templateKey: "order.delivered" };
    expect(route(unknown, contact, NOW, templates).steps).toEqual([{ kind: "text" }]);
    const proto = { ...data, templateKey: "constructor.x" };
    expect(route(proto, contact, NOW, templates).steps).toEqual([{ kind: "text" }]);
    // A number that never wrote on WhatsApp gets no template, even when asked for WhatsApp.
    expect(route({ ...data, channel: "whatsapp" }, undefined, NOW, templates).steps).toEqual([
      { kind: "text" },
    ]);
  });
});

describe("message.send", () => {
  it("sends once per idempotency key; a redelivery is acked, one in flight retried", async () => {
    const event = sendEvent();
    expect(await handleSend(deps(), event, 1)).toBe("ack");
    expect(await handleSend(deps(), event, 2)).toBe("ack");
    // Another event with the same key is the same send.
    expect(await handleSend(deps(), sendEvent({}, event.idempotencyKey), 1)).toBe("ack");
    expect(fake.calls).toHaveLength(1);
    expect(store.outbound).toHaveLength(1);
    expect(store.outbound[0]).toMatchObject({
      id: event.id,
      status: "sent",
      channelRequested: "rcs",
    });

    const inFlight = sendEvent();
    await store.tx((tx) =>
      tx.claimSend(
        {
          id: inFlight.id,
          idempotencyKey: inFlight.idempotencyKey,
          toE164: NUMBER,
          priority: "normal",
          textRedacted: "x",
          createdAt: new Date(now),
        },
        new Date(now),
        "00000000-0000-4000-8000-0000000000f1",
      ),
    );
    expect(await handleSend(deps(), inFlight, 1)).toBe("retry");
    // A try left `sending` for over a minute (it may have reached Telnyx) is never resent: it
    // ends unknown (final review M3).
    now += 61_000;
    expect(await handleSend(deps(), inFlight, 2)).toBe("ack");
    expect(fake.calls).toHaveLength(1);
    expect(failed()).toEqual(["send_unknown"]);
  });

  it("refuses a non-essential message to a number that opted out, with message.failed", async () => {
    await store.tx(async (tx) => {
      await tx.touchContact(NUMBER, "sms", new Date(NOW - 2 * HOUR));
      await tx.optOut(await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER), "STOP", new Date(NOW - HOUR));
    });
    expect(await handleSend(deps(), sendEvent({ priority: "low" }), 1)).toBe("ack");
    expect(fake.calls).toHaveLength(0);
    expect(store.outbound[0]?.status).toBe("refused");
    expect(failed()).toEqual(["opted_out"]);
    // Essential messages go to Telnyx, which decides (40300).
    await handleSend(deps(), sendEvent({ priority: "normal" }), 1);
    expect(fake.calls).toHaveLength(1);
    checkContracts();
  });

  it("a low message stays refused even after the number wrote again (review H1)", async () => {
    await store.tx(async (tx) => {
      await tx.optOut(await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER), "STOP", new Date(NOW - HOUR));
      await tx.touchContact(NUMBER, "sms", new Date(NOW - 60_000));
    });
    await handleSend(deps(), sendEvent({ priority: "low" }), 1);
    expect(fake.calls).toEqual([]);
    expect(failed()).toEqual(["opted_out"]);
  });

  it("Telnyx's STOP refusal (40300): failed opted_out, and the opt-out is recorded", async () => {
    fake = fakeSender({ rcs: [{ ok: false, code: "40300", transient: false, stop: true }] });
    expect(await handleSend(deps(), sendEvent(), 1)).toBe("ack");
    expect(failed()).toEqual(["opted_out"]);
    expect(store.optOuts.get(await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER))?.keyword).toBe(
      "40300",
    );
    // From then on a non-essential message is refused here.
    await handleSend(deps(), sendEvent({ priority: "low" }), 1);
    expect(fake.calls).toHaveLength(1);
    checkContracts();
  });

  it("WhatsApp inside the window; a window or template refusal falls back to RCS/SMS", async () => {
    await wrote("whatsapp", NOW - HOUR);
    await handleSend(
      deps(),
      sendEvent({ buttons: [{ id: "confirm:x", label: "Place order" }] }),
      1,
    );
    expect(fake.calls.map((c) => c.kind)).toEqual(["whatsapp"]);
    expect(store.outbound[0]).toMatchObject({
      channelRequested: "whatsapp",
      channelDelivered: "whatsapp",
    });

    fake = fakeSender({ whatsapp: [{ ok: false, code: "40008", transient: false }] });
    await handleSend(deps(), sendEvent(), 1);
    expect(fake.calls.map((c) => c.kind)).toEqual(["whatsapp", "rcs"]);
    expect(failed()).toEqual([]);
  });

  it("outside the window: the approved template, never free-form WhatsApp", async () => {
    await wrote("whatsapp", NOW - 25 * HOUR);
    await handleSend(
      deps(),
      sendEvent({
        templateKey: "order.ready_pickup",
        templateVars: { storeName: "Shop", totalCents: 1250 },
      }),
      1,
    );
    expect(fake.calls.map((c) => c.kind)).toEqual(["template"]);
    expect(fake.calls[0]?.template?.params).toEqual(["Shop", "$12.50"]);
    // Without a usable template: RCS/SMS, no WhatsApp at all.
    fake = fakeSender();
    await handleSend(deps(), sendEvent(), 1);
    expect(fake.calls.map((c) => c.kind)).toEqual(["rcs"]);
  });

  it("an outage is retried, then failed provider_unavailable", async () => {
    const down: SendOutcome = { ok: false, code: "http_503", transient: true };
    fake = fakeSender({ rcs: Array.from({ length: MAX_ATTEMPTS }, () => ({ ...down })) });
    const event = sendEvent();
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      expect(await handleSend(deps(), event, attempt)).toBe("retry");
      expect(store.outbound[0]?.claimedAt).toBeUndefined();
    }
    expect(await handleSend(deps(), event, MAX_ATTEMPTS)).toBe("ack");
    expect(fake.calls).toHaveLength(MAX_ATTEMPTS);
    expect(failed()).toEqual(["provider_unavailable"]);
  });

  it("a permanent refusal is failed with Telnyx's code only", async () => {
    fake = fakeSender({ rcs: [{ ok: false, code: "40310", transient: false }] });
    await handleSend(deps(), sendEvent(), 1);
    expect(failed()).toEqual(["telnyx_40310"]);
    checkContracts();
  });

  it("stores only a masked copy: no pickup code, one-time code, link token or button token", async () => {
    const text = `Code 482913. Pickup code K7P2QX. Approve: ${LINK} or heydovo.com/l/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz. Ref D4821, $12.50.`;
    await handleSend(
      deps(),
      sendEvent({
        text,
        buttons: [{ id: "va:AAAAAAAAAAAAAAAAAAAAAA", label: "Accept" }],
        linkButton: { label: "Mark ready", url: LINK },
      }),
      1,
    );
    const stored = JSON.stringify(store);
    for (const secret of ["482913", "K7P2QX", "abcdefghijABCDEF", "zzzzzzzz", "AAAAAAAAAAAA"]) {
      expect(stored).not.toContain(secret);
    }
    expect(store.outbound[0]?.textRedacted).toBe(
      "Code [REDACTED]. Pickup code [REDACTED]. Approve: https://heydovo.com/[REDACTED] or heydovo.com/[REDACTED] Ref D4821, $12.50.",
    );
    // The person gets the real text.
    expect(fake.calls[0]?.message?.text).toBe(text);
  });

  it("logs hold no text, number or code", async () => {
    fake = fakeSender({ rcs: [{ ok: false, code: "40300", transient: false, stop: true }] });
    await handleSend(deps(), sendEvent({ text: "secret words 482913" }), 1);
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const forbidden of ["secret words", "482913", "2045550123"]) {
      expect(all).not.toContain(forbidden);
    }
  });

  it("a message breaking its contract is never sent (retried into the dead-letter queue)", async () => {
    const event = sendEvent();
    expect(await handleSend(deps(), { ...event, data: { ...event.data, toE164: "123" } }, 1)).toBe(
      "retry",
    );
    expect(await handleSend(deps(), { nonsense: true }, 1)).toBe("retry");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("maskOutbound", () => {
  it("keeps ordinary words, refs and prices", () => {
    expect(maskOutbound("Thanks! Ref P12345 is $8.99, see you at 5pm. THANKS")).toBe(
      "Thanks! Ref P12345 is $8.99, see you at 5pm. THANKS",
    );
    expect(maskOutbound("va:abc_DEF-123 and VA:xyz")).toBe("va:[REDACTED] and va:[REDACTED]");
  });
});
