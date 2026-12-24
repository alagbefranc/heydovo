import { messagingGatewayEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { maskOutbound } from "../src/mask-outbound";
import { handleSend, reapSends, route } from "../src/outbound";
import type { SendDeps } from "../src/outbound";
import { publishAndReport } from "../src/publisher";
import { telnyxSender } from "../src/telnyx-send";
import type { Fetch, Sender, SendOutcome } from "../src/telnyx-send";
import { importPublicKey } from "../src/verify";
import { handleWebhook, phoneHash, sweepMedia } from "../src/webhook";
import type { WebhookDeps } from "../src/webhook";
import {
  FAKE_OPT_OUT_HASH_KEY,
  FAKE_OUR_NUMBER,
  FAKE_PROFILE_ID,
  FAKE_TELNYX_API_KEY,
  FAKE_TELNYX_PUBLIC_KEY,
} from "./fake-keys";
import {
  capturedLogger,
  inbound,
  mediaDeps,
  memoryStore,
  NOW,
  NUMBER,
  OUR_NUMBER,
  signedRequest,
  telnyxId,
  PROFILE_ID,
} from "./helpers";
import type { MemoryStore } from "./helpers";

/**
 * The independent review of slice 2 (H1, M1-M6, L1-L6): each test fails on the code before its
 * fix. Kept together so the review's findings can be traced to their tests.
 */

const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;

let store: MemoryStore;
let now: number;
let lines: string[];
let calls: string[];
let answers: SendOutcome[];

const sender: Sender = {
  sms: () => answer("sms"),
  rcs: () => answer("rcs"),
  whatsapp: () => answer("whatsapp"),
  whatsappTemplate: () => answer("template"),
};
function answer(kind: string): Promise<SendOutcome> {
  calls.push(kind);
  return Promise.resolve(
    answers.shift() ?? {
      ok: true,
      providerMessageId: `tx-${String(calls.length)}`,
      channel: kind === "sms" ? "sms" : kind === "rcs" ? "rcs" : "whatsapp",
    },
  );
}

function sendDeps(): SendDeps {
  const captured = capturedLogger();
  lines = captured.lines;
  return {
    store,
    now: () => now,
    log: captured.logger,
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    sender,
    templates: {},
    ownNumbers: [OUR_NUMBER],
  };
}

let keys = 0;
function sendEvent(data: Record<string, unknown> = {}, key?: string) {
  keys += 1;
  return buildEnvelope(
    messagingGatewayEvents["message.send"],
    {
      data: { toE164: NUMBER, text: "Hello", priority: "normal", ...data } as never,
      correlationId: "00000000-0000-7000-8000-000000000001",
      idempotencyKey: key ?? `review-key-${String(keys).padStart(4, "0")}`,
      actor: { kind: "system" },
    },
    () => now,
  );
}

const failures = () =>
  store.events
    .filter((e) => e.type === "message.failed")
    .map((e) => [e.data["messageId"], e.data["error"]]);

beforeEach(() => {
  store = memoryStore();
  now = NOW;
  calls = [];
  answers = [];
});

async function webhookDeps(overrides: Partial<WebhookDeps> = {}): Promise<WebhookDeps> {
  const captured = capturedLogger();
  lines = captured.lines;
  return {
    store,
    now: () => now,
    log: captured.logger,
    publicKey: await importPublicKey(FAKE_TELNYX_PUBLIC_KEY),
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    profileId: PROFILE_ID,
    media: mediaDeps(),
    ownNumbers: [OUR_NUMBER],
    ...overrides,
  };
}
const post = async (deps: WebhookDeps, body: string) =>
  handleWebhook(
    deps,
    await signedRequest(body, { timestamp: Math.floor(now / 1000) }),
    "00000000-0000-7000-8000-0000000000c1",
  );

describe("H1: a non-essential message never reaches a number that opted out", () => {
  it("a repeat STOP does not move the routing record, and a low send stays refused", async () => {
    const deps = await webhookDeps();
    await post(deps, inbound({ text: "hi" }));
    now += HOUR;
    await post(deps, inbound({ text: "STOP" }));
    now += HOUR;
    await post(deps, inbound({ text: "STOP" }));
    expect(store.contacts.get(NUMBER)?.lastInboundAt).toEqual(new Date(NOW));
    expect(await handleSend(sendDeps(), sendEvent({ priority: "low" }), 1)).toBe("ack");
    expect(calls).toEqual([]);
    expect(failures().map(([, e]) => e)).toEqual(["opted_out"]);
  });

  it("WhatsApp a week later does not lift it either; an essential message still goes to Telnyx", async () => {
    await store.tx(async (tx) => {
      await tx.optOut(await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER), "STOP", new Date(NOW));
      await tx.touchContact(NUMBER, "whatsapp", new Date(NOW + 7 * 24 * HOUR));
    });
    now = NOW + 7 * 24 * HOUR + MINUTE;
    await handleSend(sendDeps(), sendEvent({ priority: "low" }), 1);
    expect(calls).toEqual([]);
    await handleSend(sendDeps(), sendEvent({ priority: "high" }), 1);
    expect(calls).toEqual(["whatsapp"]);
  });
});

describe("M1, L5: one row per key; only the claim's holder records the outcome", () => {
  it("a second event with the same key finishes the first event's row", async () => {
    const first = sendEvent();
    await store.tx((tx) =>
      tx.claimSend(
        {
          id: first.id,
          idempotencyKey: first.idempotencyKey,
          toE164: NUMBER,
          priority: "normal",
          textRedacted: "x",
          createdAt: new Date(now),
        },
        new Date(now),
        "00000000-0000-4000-8000-00000000c1a1",
      ),
    );
    // Its try was released for a retry (Telnyx did not take it).
    await store.tx((tx) => tx.releaseSend(first.id, "00000000-0000-4000-8000-00000000c1a1"));
    answers = [{ ok: false, code: "40310", transient: false }];
    const second = sendEvent({}, first.idempotencyKey);
    expect(second.id).not.toBe(first.id);
    expect(await handleSend(sendDeps(), second, 1)).toBe("ack");
    expect(store.outbound).toHaveLength(1);
    expect(store.outbound[0]).toMatchObject({ id: first.id, status: "failed" });
    expect(failures()).toEqual([[first.id, "telnyx_40310"]]);
  });

  it("only the claim's token records or releases it", async () => {
    const row = {
      id: "00000000-0000-7000-8000-00000000c1b1",
      idempotencyKey: "review-key-l5",
      toE164: NUMBER,
      priority: "normal" as const,
      textRedacted: "x",
      createdAt: new Date(now),
    };
    const holder = "00000000-0000-4000-8000-00000000c1b2";
    const other = "00000000-0000-4000-8000-00000000c1b3";
    expect(await store.tx((tx) => tx.claimSend(row, new Date(now), holder))).toBe(row.id);
    const at = new Date(now + 1000);
    expect(
      await store.tx((tx) => tx.finishSend(row.id, other, { status: "failed", error: "x", at })),
    ).toBe(false);
    await store.tx((tx) => tx.releaseSend(row.id, other));
    expect(store.outbound[0]).toMatchObject({ status: "sending", claimToken: holder });
    expect(await store.tx((tx) => tx.finishSend(row.id, holder, { status: "sent", at }))).toBe(
      true,
    );
    expect(store.outbound[0]?.status).toBe("sent");
  });
});

describe("final review M3: a try that held its claim is never resent", () => {
  it("Telnyx accepted but the record failed: the redelivery ends it unknown, no second send", async () => {
    const event = sendEvent();
    // Claim commits, Telnyx accepts, then the finishing transaction fails (an outage).
    const real = store.tx.bind(store);
    let txs = 0;
    store.tx = (work) => {
      txs += 1;
      if (txs === 2) return Promise.reject(Object.assign(new Error("down"), { code: "08006" }));
      return real(work);
    };
    await expect(handleSend(sendDeps(), event, 1)).rejects.toThrow("down");
    store.tx = real;
    expect(calls).toEqual(["rcs"]);
    // Within the minute the try may still be running: retried later.
    now += 30_000;
    expect(await handleSend(sendDeps(), event, 2)).toBe("retry");
    now += 31_000;
    expect(await handleSend(sendDeps(), event, 3)).toBe("ack");
    expect(calls).toEqual(["rcs"]);
    expect(store.outbound[0]).toMatchObject({ status: "unknown", error: "send_unknown" });
    expect(failures()).toEqual([[event.id, "send_unknown"]]);
  });
});

describe("final review M2: Telnyx's STOP refusal is published as an opt-out", () => {
  it("records it and publishes messaging.opted_out once", async () => {
    answers = [
      { ok: false, code: "40300", transient: false, stop: true },
      { ok: false, code: "40300", transient: false, stop: true },
    ];
    await handleSend(sendDeps(), sendEvent(), 1);
    await handleSend(sendDeps(), sendEvent(), 1);
    const optedOut = store.events.filter((e) => e.type === "messaging.opted_out");
    expect(optedOut.map((e) => e.data)).toEqual([{ phoneE164: NUMBER, keyword: "40300" }]);
  });
});

describe("final review L3: a message the database refuses is failed, not dead-lettered", () => {
  it("publishes message.failed invalid_message and acks", async () => {
    store.failNext = "22021";
    const event = sendEvent({ text: "bad \u0000 byte" });
    expect(await handleSend(sendDeps(), event, 1)).toBe("ack");
    expect(calls).toEqual([]);
    expect(failures()).toEqual([[event.id, "invalid_message"]]);
    // An outage is still retried.
    store.failNext = "08006";
    await expect(handleSend(sendDeps(), sendEvent(), 1)).rejects.toThrow();
  });
});

describe("final review L4: a send with no final receipt after 24 h", () => {
  it("is marked unconfirmed by the sweep with a receipt_missing warning, publishing nothing", async () => {
    await handleSend(sendDeps(), sendEvent(), 1);
    now += 24 * HOUR - MINUTE;
    await reapSends(sendDeps());
    expect(store.outbound[0]?.status).toBe("sent");
    now += 2 * MINUTE;
    await reapSends(sendDeps());
    expect(store.outbound[0]?.status).toBe("unconfirmed");
    expect(lines.some((l) => l.includes('"receipt_missing"'))).toBe(true);
    expect(store.events).toHaveLength(0);
  });
});

describe("M2: only a synchronous STOP refusal records an opt-out", () => {
  const refusal =
    (title: string): Fetch =>
    () =>
      Promise.resolve(
        new Response(JSON.stringify({ errors: [{ code: "40300", title, detail: NUMBER }] }), {
          status: 403,
        }),
      );
  const config = {
    apiKey: FAKE_TELNYX_API_KEY,
    from: FAKE_OUR_NUMBER,
    messagingProfileId: FAKE_PROFILE_ID,
    rcsAgentId: "",
  };

  it("Telnyx's answer says STOP only when its title does", async () => {
    expect(
      await telnyxSender(config, refusal("Blocked due to STOP message")).sms({
        to: NUMBER,
        text: "x",
      }),
    ).toEqual({ ok: false, code: "40300", transient: false, stop: true });
    expect(
      await telnyxSender(config, refusal("Number not assigned to messaging profile")).sms({
        to: NUMBER,
        text: "x",
      }),
    ).toEqual({ ok: false, code: "40300", transient: false });
  });

  it("a 40300 that is not a STOP is a plain failure, with no opt-out row", async () => {
    answers = [{ ok: false, code: "40300", transient: false }];
    await handleSend(sendDeps(), sendEvent(), 1);
    expect(failures().map(([, e]) => e)).toEqual(["telnyx_40300"]);
    expect(store.optOuts.size).toBe(0);
    answers = [{ ok: false, code: "40300", transient: false, stop: true }];
    await handleSend(sendDeps(), sendEvent(), 1);
    expect(failures().map(([, e]) => e)).toEqual(["telnyx_40300", "opted_out"]);
    expect(store.optOuts.size).toBe(1);
  });
});

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe("M3: the Telnyx key goes only to api.telnyx.com", () => {
  it("an MMS media host gets no Authorization header; the WhatsApp media endpoint does", async () => {
    const asked: [string, string | null][] = [];
    const fetcher: Fetch = (url, init) => {
      asked.push([url, new Headers(init.headers).get("authorization")]);
      return Promise.resolve(new Response(JPEG, { headers: { "content-type": "image/jpeg" } }));
    };
    const { storeMedia } = await import("../src/media");
    await storeMedia(
      [{ url: "https://media.telnyx.com/a.jpg" }, { whatsappId: "1330663939258924" }],
      "tx-m3",
      mediaDeps({ fetch: fetcher }),
    );
    expect(asked).toEqual([
      ["https://media.telnyx.com/a.jpg", null],
      [
        expect.stringMatching(/^https:\/\/api\.telnyx\.com\/v2\/whatsapp\/media\//),
        `Bearer ${FAKE_TELNYX_API_KEY}`,
      ],
    ]);
  });
});

describe("M4: stored and acked first; photos copied afterwards", () => {
  const photo = (text: string) =>
    inbound({
      type: "MMS",
      text,
      media: [{ url: "https://media.telnyx.com/slow.jpg", content_type: "image/jpeg" }],
    });

  it("a slow download does not delay the ack; message.received follows the copy", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher: Fetch = async () => {
      await gate;
      return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
    };
    const deferred: Promise<unknown>[] = [];
    const deps = await webhookDeps({
      media: mediaDeps({ fetch: fetcher }),
      defer: (work) => deferred.push(work),
    });
    const body = photo("my list");
    expect((await post(deps, body)).status).toBe(200);
    expect(store.inbound[0]).toMatchObject({ mediaPending: true, mediaKeys: [] });
    expect(store.events.filter((e) => e.type === "message.received")).toHaveLength(0);
    release();
    await Promise.all(deferred);
    const id = (JSON.parse(body) as { data: { payload: { id: string } } }).data.payload.id;
    const received = store.events.filter((e) => e.type === "message.received");
    expect(received.map((e) => e.data["mediaRefs"])).toEqual([[`inbound/${id}/0`]]);
    expect(received[0]?.data["textRedacted"]).toBe("my list");
    expect(store.inbound[0]).toMatchObject({ mediaPending: false, mediaKeys: [`inbound/${id}/0`] });
  });

  it("a STOP caption or a redelivery copies nothing", async () => {
    let fetched = 0;
    const fetcher: Fetch = () => {
      fetched += 1;
      return Promise.resolve(new Response(JPEG, { headers: { "content-type": "image/jpeg" } }));
    };
    const deps = await webhookDeps({ media: mediaDeps({ fetch: fetcher }) });
    await post(deps, photo("STOP"));
    const body = photo("list");
    await post(deps, body);
    await post(deps, body);
    expect(fetched).toBe(1);
  });

  it("a copy that never finished is published by the sweep, without photos", async () => {
    const deps = await webhookDeps({ defer: () => undefined });
    await post(deps, photo("list"));
    expect(await sweepMedia(deps)).toBe(0);
    now += 3 * MINUTE;
    expect(await sweepMedia(deps)).toBe(1);
    expect(await sweepMedia(deps)).toBe(0);
    const received = store.events.filter((e) => e.type === "message.received");
    expect(received.map((e) => e.data["mediaRefs"])).toEqual([[]]);
    expect(store.inbound[0]?.mediaPending).toBe(false);
  });
});

describe("M5: a send never ends silently", () => {
  it("the sweep fails a send stuck in a try (unknown) or left released (unavailable)", async () => {
    const row = (n: string) => ({
      id: `00000000-0000-7000-8000-00000000d00${n}`,
      idempotencyKey: `review-key-m5-${n}`,
      toE164: NUMBER,
      priority: "normal" as const,
      textRedacted: "x",
      createdAt: new Date(now),
    });
    await store.tx(async (tx) => {
      await tx.claimSend(row("1"), new Date(now), "00000000-0000-4000-8000-00000000d101");
      await tx.claimSend(row("2"), new Date(now), "00000000-0000-4000-8000-00000000d102");
      await tx.releaseSend(row("2").id, "00000000-0000-4000-8000-00000000d102");
    });
    const deps = sendDeps();
    now += 10 * MINUTE;
    expect(await reapSends(deps)).toBe(0);
    now += 6 * MINUTE;
    expect(await reapSends(deps)).toBe(2);
    expect(store.outbound.map((r) => [r.status, r.error])).toEqual([
      ["unknown", "send_unknown"],
      ["failed", "provider_unavailable"],
    ]);
    expect(failures()).toEqual([
      [row("1").id, "send_unknown"],
      [row("2").id, "provider_unavailable"],
    ]);
    expect(await reapSends(deps)).toBe(0);
  });
});

describe("M6: an answer we never got is not sent again", () => {
  it("no answer or a 5xx other than 503 is ambiguous; 429 and 503 are retried", async () => {
    const config = {
      apiKey: FAKE_TELNYX_API_KEY,
      from: FAKE_OUR_NUMBER,
      messagingProfileId: FAKE_PROFILE_ID,
      rcsAgentId: "",
    };
    const status =
      (s: number): Fetch =>
      () =>
        Promise.resolve(new Response("{}", { status: s }));
    const down: Fetch = () => Promise.reject(new Error("timeout"));
    const sms = (f: Fetch) => telnyxSender(config, f).sms({ to: NUMBER, text: "x" });
    expect(await sms(down)).toEqual({
      ok: false,
      code: "provider_unreachable",
      transient: false,
      ambiguous: true,
    });
    expect(await sms(status(502))).toMatchObject({ transient: false, ambiguous: true });
    expect(await sms(status(503))).toEqual({ ok: false, code: "http_503", transient: true });
    expect(await sms(status(429))).toEqual({ ok: false, code: "http_429", transient: true });
  });

  it("an ambiguous try is recorded unknown, failed send_unknown, and never resent", async () => {
    answers = [{ ok: false, code: "provider_unreachable", transient: false, ambiguous: true }];
    const event = sendEvent();
    expect(await handleSend(sendDeps(), event, 1)).toBe("ack");
    expect(await handleSend(sendDeps(), event, 2)).toBe("ack");
    expect(calls).toEqual(["rcs"]);
    expect(store.outbound[0]).toMatchObject({ status: "unknown", error: "send_unknown" });
    expect(failures()).toEqual([[event.id, "send_unknown"]]);
  });
});

describe("L1: stored copies", () => {
  it("mask spaced or hyphenated one-time codes and lower-case pickup codes", () => {
    expect(maskOutbound("Code 123 456 or 123-456, pickup k7p2qx")).toBe(
      "Code [REDACTED] or [REDACTED], pickup [REDACTED]",
    );
    expect(maskOutbound("2 bags, $12.50, ref D4821, Thanks")).toBe(
      "2 bags, $12.50, ref D4821, Thanks",
    );
  });
});

describe("L2: SMS asked for, or last written from, is sent as plain SMS", () => {
  it("routes and sends it as SMS", async () => {
    expect(route({ channel: "sms" }, undefined, now, {})).toEqual({
      requested: "sms",
      steps: [{ kind: "sms" }],
    });
    await store.tx((tx) => tx.touchContact(NUMBER, "sms", new Date(now)));
    await handleSend(sendDeps(), sendEvent(), 1);
    expect(calls).toEqual(["sms"]);
    expect(store.outbound[0]).toMatchObject({ channelRequested: "sms", channelDelivered: "sms" });
  });
});

describe("L4: delivery_unconfirmed is not final", () => {
  it("publishes nothing; a later delivered receipt moves it on and publishes once", async () => {
    const deps = await webhookDeps();
    const id = "00000000-0000-7000-8000-00000000e401";
    await store.tx(async (tx) => {
      await tx.claimSend(
        {
          id,
          idempotencyKey: "review-key-l4",
          toE164: NUMBER,
          priority: "normal",
          textRedacted: "x",
          createdAt: new Date(now),
        },
        new Date(now),
        "00000000-0000-4000-8000-00000000e402",
      );
      await tx.finishSend(id, "00000000-0000-4000-8000-00000000e402", {
        status: "sent",
        channelDelivered: "sms",
        providerMessageId: "tx-l4",
        at: new Date(now),
      });
    });
    const receipt = (status: string) =>
      JSON.stringify({
        data: {
          record_type: "event",
          id: telnyxId(),
          event_type: "message.finalized",
          payload: {
            id: "tx-l4",
            direction: "outbound",
            type: "SMS",
            to: [{ phone_number: NUMBER, status }],
            messaging_profile_id: PROFILE_ID,
          },
        },
      });
    await post(deps, receipt("delivery_unconfirmed"));
    expect(store.outbound[0]?.status).toBe("unconfirmed");
    expect(store.events).toHaveLength(0);
    await post(deps, receipt("delivered"));
    await post(deps, receipt("delivered"));
    expect(store.outbound[0]?.status).toBe("delivered");
    expect(store.events.map((e) => e.type)).toEqual(["message.delivered"]);
  });
});

describe("L6: the publisher reports a stuck outbox", () => {
  it("warns outbox_stale past 15 minutes, with the oldest age and the failed count", async () => {
    let clock = NOW;
    const memory = createMemoryDb(() => clock);
    const event = buildEnvelope(
      messagingGatewayEvents["messaging.opted_out"],
      {
        data: { phoneE164: NUMBER, keyword: "STOP" },
        correlationId: "00000000-0000-7000-8000-000000000001",
        idempotencyKey: "telnyx:x:opted_out",
        actor: { kind: "system" },
      },
      () => clock,
    );
    await memory.db.transaction((tx) => memory.outbox.insert(tx, event));
    const captured = capturedLogger();
    await publishAndReport(memory.db, {}, captured.logger, memory.outbox);
    expect(captured.lines.join("\n")).not.toContain("outbox_stale");
    clock += 16 * MINUTE;
    await publishAndReport(memory.db, {}, captured.logger, memory.outbox);
    const stale = captured.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l["message"] === "outbox_stale");
    expect(stale).toMatchObject({ level: "warn", failed: 1 });
    expect(Number(stale?.["oldestMs"])).toBeGreaterThanOrEqual(15 * MINUTE);
    expect(memory.rows()).toHaveLength(1);
  });
});

describe("D-113: the inbound rate limit (RATE_LIMIT_INBOUND, 30 a minute per sender)", () => {
  it("keyed by the number's hash; over it nothing is stored and the webhook is acked", async () => {
    const keysSeen: string[] = [];
    let allow = true;
    const deps = await webhookDeps({
      limiter: {
        limit: ({ key }) => {
          keysSeen.push(key);
          return Promise.resolve({ success: allow });
        },
      },
    });
    await post(deps, inbound({ text: "one" }));
    allow = false;
    expect((await post(deps, inbound({ text: "two" }))).status).toBe(200);
    expect(store.inbound.map((r) => r.textRedacted)).toEqual(["one"]);
    expect(keysSeen).toEqual([
      `inbound|${await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER)}`,
      `inbound|${await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER)}`,
    ]);
    expect(keysSeen.join()).not.toContain("2045550123");
    expect(lines.some((l) => l.includes('"rate_limited"'))).toBe(true);
    expect(lines.join("\n")).not.toContain("2045550123");
    // An opt-out is never limited.
    await post(deps, inbound({ text: "STOP" }));
    expect(store.optOuts.size).toBe(1);
    expect(keysSeen).toHaveLength(2);
  });

  it("a limiter that fails lets the message through", async () => {
    const deps = await webhookDeps({
      limiter: { limit: () => Promise.reject(new Error("down")) },
    });
    await post(deps, inbound({ text: "hi" }));
    expect(store.inbound).toHaveLength(1);
  });
});

describe("D-113: Telnyx's START reply is the one opt-in reply", () => {
  it("Telnyx's START flag opts back in and publishes messaging.opted_in; Dovo sends no reply", async () => {
    const deps = await webhookDeps();
    await post(deps, inbound({ text: "STOP" }));
    await post(deps, inbound({ text: "  start ", autoresponse_type: "START" }));
    await post(deps, inbound({ text: "ARRÊT" }));
    await post(deps, inbound({ text: "Reprendre", autoresponse_type: "START" }));
    expect(store.events.map((e) => e.type)).toEqual([
      "messaging.opted_out",
      "messaging.opted_in",
      "messaging.opted_out",
      "messaging.opted_in",
    ]);
    // No sender is wired into the webhook at all (src/webhook.ts WebhookDeps).
  });

  it("only Telnyx's exact STOP / START / HELP values count; guessed ones are ignored", async () => {
    const deps = await webhookDeps();
    await post(deps, inbound({ text: "please stop", autoresponse_type: "Stop" }));
    for (const flag of ["opt_in", "unstop", "start_now"]) {
      await post(deps, inbound({ text: "hello", autoresponse_type: flag }));
    }
    await post(deps, inbound({ text: "x", autoresponse_type: "opt_out" }));
    await post(deps, inbound({ text: "HELP", autoresponse_type: "HELP" }));
    expect(store.optOuts.size).toBe(1);
    expect(store.events.filter((e) => e.type === "messaging.opted_in")).toHaveLength(0);
    // The four guesses and HELP (Telnyx also replies to HELP) reach the agent.
    expect(store.events.filter((e) => e.type === "message.received")).toHaveLength(5);
  });
});

describe("final review L1, L2: the limiter", () => {
  it("never counts opt-out or opt-in words (last check 3)", async () => {
    const keysSeen: string[] = [];
    const deps = await webhookDeps({
      limiter: {
        limit: ({ key }) => {
          keysSeen.push(key);
          return Promise.resolve({ success: false });
        },
      },
    });
    await post(deps, inbound({ text: "STOP" }));
    await post(deps, inbound({ text: "START", autoresponse_type: "START" }));
    expect(keysSeen).toHaveLength(0);
    expect(store.optOuts.size).toBe(0);
    // An unflagged START is an ordinary message, and counts.
    await post(deps, inbound({ text: "START" }));
    expect(keysSeen).toHaveLength(1);
  });

  it("runs before masking: a limited message never reaches the secret check", async () => {
    let checked = 0;
    const deps = await webhookDeps({
      check: (candidates) => {
        checked += 1;
        return Promise.resolve(candidates.map(() => "unavailable" as const));
      },
      limiter: { limit: () => Promise.resolve({ success: false }) },
    });
    await post(deps, inbound({ text: "my pin is 4821" }));
    expect(checked).toBe(0);
    expect(store.inbound).toHaveLength(0);
  });
});

describe("final review L6: a START caption from a number not opted out", () => {
  it("is a photo like any other: copied, then message.received", async () => {
    let fetched = 0;
    const fetcher: Fetch = () => {
      fetched += 1;
      return Promise.resolve(new Response(JPEG, { headers: { "content-type": "image/jpeg" } }));
    };
    const deps = await webhookDeps({ media: mediaDeps({ fetch: fetcher }) });
    await post(
      deps,
      inbound({
        type: "MMS",
        text: "START",
        media: [{ url: "https://media.telnyx.com/s.jpg", content_type: "image/jpeg" }],
      }),
    );
    expect(fetched).toBe(1);
    const received = store.events.filter((e) => e.type === "message.received");
    expect((received[0]?.data["mediaRefs"] as string[]).length).toBe(1);
    expect(store.inbound[0]?.mediaPending).toBe(false);
  });
});

describe("opt-in: Telnyx's flag on SMS; a strict START / UNSTOP on WhatsApp and RCS (D-114)", () => {
  const whatsapp = (body: string) =>
    inbound({ type: "WHATSAPP", text: undefined, body: { type: "text", text: { body } } });
  const optedIn = () => store.events.filter((e) => e.type === "messaging.opted_in");

  it("on SMS/MMS only the flag counts; REPRENDRE or a loose START never opts in", async () => {
    const deps = await webhookDeps();
    await post(deps, inbound({ text: "STOP" }));
    await post(deps, inbound({ type: "SMS", text: "START" }));
    await post(
      deps,
      inbound({
        type: "MMS",
        text: "START",
        media: [{ url: "https://media.telnyx.com/s.jpg", content_type: "image/jpeg" }],
      }),
    );
    await post(deps, whatsapp("REPRENDRE"));
    await post(deps, inbound({ type: "RCS", text: undefined, body: { text: "START." } }));
    expect(store.optOuts.size).toBe(1);
    expect(optedIn()).toHaveLength(0);
    expect(store.events.filter((e) => e.type === "message.received")).toHaveLength(4);
    await post(deps, inbound({ type: "SMS", text: "START", autoresponse_type: "START" }));
    expect(store.optOuts.size).toBe(0);
  });

  it("WhatsApp START and RCS UNSTOP opt an opted-out number back in, keyword START", async () => {
    const deps = await webhookDeps();
    await post(deps, inbound({ text: "STOP" }));
    await post(deps, whatsapp(" start "));
    expect(store.optOuts.size).toBe(0);
    await post(deps, inbound({ text: "STOP" }));
    await post(deps, inbound({ type: "RCS", text: undefined, body: { text: "Unstop" } }));
    expect(store.optOuts.size).toBe(0);
    expect(optedIn().map((e) => e.data["keyword"])).toEqual(["START", "START"]);
    expect(store.events.filter((e) => e.type === "message.received")).toHaveLength(0);
  });
});

describe("D-114: a flagged START skips the limiter only from an opted-out number", () => {
  it("500 flagged STARTs from a number not opted out are limited", async () => {
    let count = 0;
    const deps = await webhookDeps({
      limiter: { limit: () => Promise.resolve({ success: (count += 1) <= 30 }) },
    });
    for (let i = 0; i < 500; i += 1) {
      await post(deps, inbound({ text: "START", autoresponse_type: "START" }));
    }
    expect(count).toBe(500);
    expect(store.inbound).toHaveLength(30);
  });
});

describe("only our own profile and number (shared Telnyx account)", () => {
  const OTHER = "00000000-0000-4000-8000-0000000000bb";

  it("a signed inbound for another profile, or to another number, stores nothing and is acked", async () => {
    const deps = await webhookDeps();
    const a = await post(deps, inbound({ text: "STOP", messaging_profile_id: OTHER }));
    const b = await post(deps, inbound({ text: "hi", to: [{ phone_number: "+12045550199" }] }));
    const c = await post(deps, inbound({ text: "hi", messaging_profile_id: undefined }));
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(store.inbound).toHaveLength(0);
    expect(store.events).toHaveLength(0);
    expect(store.optOuts.size).toBe(0);
    const warned = lines.filter((l) => l.includes('"foreign_profile"'));
    expect(warned).toHaveLength(3);
    expect(JSON.stringify(warned)).not.toMatch(/\+1204/);
  });

  it("a receipt for another profile is ignored", async () => {
    await handleSend(sendDeps(), sendEvent(), 1);
    const providerId = store.outbound[0]?.providerMessageId ?? "";
    await post(
      await webhookDeps(),
      JSON.stringify({
        data: {
          record_type: "event",
          id: telnyxId(),
          event_type: "message.finalized",
          payload: {
            id: providerId,
            direction: "outbound",
            type: "RCS",
            to: [{ phone_number: NUMBER, status: "delivered" }],
            messaging_profile_id: OTHER,
          },
        },
      }),
    );
    expect(store.outbound[0]?.status).toBe("sent");
  });
});

describe("last check 4: a lost claim still keeps what Telnyx told us", () => {
  it("records the STOP opt-out and the Telnyx id even when the row was abandoned", async () => {
    const event = sendEvent();
    const real = store.tx.bind(store);
    // Telnyx answers after the row was abandoned by another delivery.
    const abandoning: Sender = {
      ...sender,
      rcs: async () => {
        await real((tx) => tx.abandonSend(event.idempotencyKey, new Date(now + 1)));
        return { ok: false, code: "40300", transient: false, stop: true };
      },
    };
    await handleSend({ ...sendDeps(), sender: abandoning }, event, 1);
    expect(store.optOuts.size).toBe(1);
    expect(store.events.filter((e) => e.type === "messaging.opted_out")).toHaveLength(1);

    const second = sendEvent();
    const accepted: Sender = {
      ...sender,
      rcs: async () => {
        await real((tx) => tx.abandonSend(second.idempotencyKey, new Date(now + 1)));
        return { ok: true, providerMessageId: "tx-late", channel: "rcs" };
      },
    };
    await handleSend({ ...sendDeps(), sender: accepted }, second, 1);
    expect(store.outbound[1]).toMatchObject({ status: "unknown", providerMessageId: "tx-late" });
    const deps = await webhookDeps();
    await post(
      deps,
      JSON.stringify({
        data: {
          record_type: "event",
          id: telnyxId(),
          event_type: "message.finalized",
          payload: {
            id: "tx-late",
            direction: "outbound",
            type: "RCS",
            to: [{ phone_number: NUMBER, status: "delivered" }],
            messaging_profile_id: PROFILE_ID,
          },
        },
      }),
    );
    expect(store.outbound[1]?.status).toBe("delivered");
  });
});

describe("last check 5: invalid_message is final; an id clash is a duplicate", () => {
  it("a refused message leaves a failed row, so a redelivery publishes nothing more", async () => {
    store.failNext = "22021";
    const event = sendEvent({ text: "bad \u0000 byte" });
    await handleSend(sendDeps(), event, 1);
    expect(store.outbound[0]).toMatchObject({ status: "failed", error: "invalid_message" });
    await handleSend(sendDeps(), event, 2);
    expect(failures()).toEqual([[event.id, "invalid_message"]]);
  });

  it("a clash on the row's primary key is acked as a duplicate, publishing nothing", async () => {
    const real = store.tx.bind(store);
    let first = true;
    store.tx = (work) => {
      if (first) {
        first = false;
        return Promise.reject(
          Object.assign(new Error("dup"), { code: "23505", constraint: "outbound_messages_pkey" }),
        );
      }
      return real(work);
    };
    expect(await handleSend(sendDeps(), sendEvent(), 1)).toBe("ack");
    expect(store.events).toHaveLength(0);
    expect(calls).toEqual([]);
  });
});

describe("last check 6: unconfirmed never moves back to sent", () => {
  it("a late message.sent leaves it unconfirmed; a final receipt still moves it", async () => {
    await handleSend(sendDeps(), sendEvent(), 1);
    const providerId = store.outbound[0]?.providerMessageId ?? "";
    const receipt = (eventType: string, status: string) =>
      JSON.stringify({
        data: {
          record_type: "event",
          id: telnyxId(),
          event_type: eventType,
          payload: {
            id: providerId,
            direction: "outbound",
            type: "RCS",
            to: [{ phone_number: NUMBER, status }],
            messaging_profile_id: PROFILE_ID,
          },
        },
      });
    const deps = await webhookDeps();
    await post(deps, receipt("message.finalized", "delivery_unconfirmed"));
    await post(deps, receipt("message.sent", "sent"));
    expect(store.outbound[0]?.status).toBe("unconfirmed");
    await post(deps, receipt("message.finalized", "delivered"));
    expect(store.outbound[0]?.status).toBe("delivered");
  });
});

it("logs of the fixes hold no number or text", () => {
  expect(lines.join("\n")).not.toContain("2045550123");
});
