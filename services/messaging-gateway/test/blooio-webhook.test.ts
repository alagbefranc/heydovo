import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import { beforeEach, describe, expect, it } from "vitest";

import { importBlooioSecret } from "../src/blooio-verify";
import { handleBlooioWebhook } from "../src/webhook";
import type { BlooioWebhookDeps } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY } from "./fake-keys";
import { capturedLogger, memoryStore, NOW, NUMBER, OUR_NUMBER } from "./helpers";
import type { MemoryStore } from "./helpers";

/**
 * The Blooio iMessage line's webhook (D-162; docs/SECURITY.md, the webhook rule; THREAT_MODEL
 * boundary 17): the signature first, then only an iMessage from an E.164 sender on our line is
 * taken, and it goes through the same masking, keywords and storage as a Telnyx text.
 */
const SECRET = "whsec_fakefakefakefakefakefakefakefake0000";
const CHANNEL = "ch_test0000line";
const LINE = "+12045550199";
const CORRELATION = "00000000-0000-7000-8000-000000000001";

let store: MemoryStore;
let lines: string[];
let deps: BlooioWebhookDeps;

beforeEach(async () => {
  store = memoryStore();
  const captured = capturedLogger();
  lines = captured.lines;
  deps = {
    store,
    now: () => NOW,
    log: captured.logger,
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    enabled: true,
    key: await importBlooioSecret(SECRET),
    channelId: CHANNEL,
    ownNumbers: [OUR_NUMBER],
  };
});

let ids = 0;
/** A Blooio v4 `message.received` webhook body, as its docs show one, for our line. */
function event(data: Record<string, unknown> = {}, top: Record<string, unknown> = {}): string {
  ids += 1;
  return JSON.stringify({
    id: `evt_test${String(ids)}`,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: NOW,
    organization_id: "org_test",
    ...top,
    data: {
      message_id: `msg_test${String(ids)}`,
      chat_id: "chat_test1",
      channel_id: CHANNEL,
      channel_type: "blooio",
      channel_address: LINE,
      kind: "received",
      direction: "inbound",
      status: "received",
      protocol: "imessage",
      message_type: "text",
      text: "Can I get groceries from Kensington?",
      sender: NUMBER,
      recipient: LINE,
      contact: { contact_id: "ct_test1", identifier: NUMBER, name: null },
      group: null,
      attachments: [],
      ...data,
    },
  });
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

async function sign(body: string, timestamp: number, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)),
  );
}

/** A request signed as Blooio signs: `X-Blooio-Signature: t=<seconds>,v1=<hex HMAC>`. */
async function signed(
  body: string,
  options: { timestamp?: number; secret?: string; header?: string; sendBody?: string } = {},
): Promise<Request> {
  const timestamp = options.timestamp ?? Math.floor(NOW / 1000);
  const header =
    options.header ?? `t=${String(timestamp)},v1=${await sign(body, timestamp, options.secret)}`;
  return new Request("https://gateway.test/webhooks/blooio", {
    method: "POST",
    headers: { "content-type": "application/json", "x-blooio-signature": header },
    body: options.sendBody ?? body,
  });
}

const take = async (request: Request) => handleBlooioWebhook(deps, request, CORRELATION);
const send = async (body: string) => take(await signed(body));
const ofType = (type: string) => store.events.filter((e) => e.type === type);
const received = () => ofType("message.received").map((e) => e.data);

function checkContracts(): void {
  for (const e of store.events) {
    const def = (messagingGatewayEvents as Record<string, EventDef | undefined>)[e.type];
    if (def === undefined) throw new Error(`not a messaging-gateway event: ${e.type}`);
    expect(parseEvent(def, e).ok, e.type).toBe(true);
  }
}

describe("the signature (HMAC-SHA256 over t.rawBody, before any parse)", () => {
  it("takes a correctly signed iMessage: stored, published as channel imessage", async () => {
    const response = await send(event());
    expect(response.status).toBe(200);
    expect(store.inbound).toHaveLength(1);
    expect(store.inbound[0]).toMatchObject({ channel: "imessage", fromE164: NUMBER, type: "text" });
    expect(received()).toEqual([
      expect.objectContaining({ fromE164: NUMBER, channel: "imessage", type: "text" }),
    ]);
    expect(store.contacts.get(NUMBER)?.lastInboundChannel).toBe("imessage");
    checkContracts();
  });

  it("refuses a missing, malformed, doubled or forged signature, storing nothing", async () => {
    const body = event();
    const t = Math.floor(NOW / 1000);
    const good = await sign(body, t);
    const bad = [
      new Request("https://gateway.test/webhooks/blooio", { method: "POST", body }),
      await signed(body, { header: "" }),
      await signed(body, { header: `v1=${good}` }),
      await signed(body, { header: `t=${String(t)}` }),
      await signed(body, { header: `t=${String(t)},v1=${good.toUpperCase()}` }),
      await signed(body, { header: `t=${String(t)},v1=${good.slice(2)}` }),
      await signed(body, { header: `t=${String(t)}.0,v1=${good}` }),
      await signed(body, { header: `t=${String(t)},v1=${good},v1=${good}` }),
      await signed(body, { header: `t=${String(t)},t=${String(t)},v1=${good}` }),
      // Two headers arrive joined by ", ".
      await signed(body, { header: `t=${String(t)},v1=${good}, t=${String(t)},v1=${good}` }),
      await signed(body, { secret: "whsec_someoneelsessecret0000000000000000" }),
      await signed(body, { sendBody: body.replace("groceries", "groceriez") }),
      await signed(body, { sendBody: `${body} ` }),
    ];
    for (const request of bad) expect((await take(request)).status).toBe(401);
    expect(store.inbound).toHaveLength(0);
    expect(store.events).toHaveLength(0);
  });

  it("refuses a timestamp over 5 minutes old or ahead, and takes one just inside", async () => {
    const now = Math.floor(NOW / 1000);
    expect((await take(await signed(event(), { timestamp: now - 301 }))).status).toBe(401);
    expect((await take(await signed(event(), { timestamp: now + 301 }))).status).toBe(401);
    expect((await take(await signed(event(), { timestamp: now - 300 }))).status).toBe(200);
    expect((await take(await signed(event(), { timestamp: now + 300 }))).status).toBe(200);
    expect(store.inbound).toHaveLength(2);
  });

  it("refuses a body over 256 KiB before verifying it", async () => {
    const body = event({ text: "x".repeat(300 * 1024) });
    expect((await send(body)).status).toBe(413);
    expect(store.inbound).toHaveLength(0);
  });
});

describe("the flag and the line", () => {
  it("with the flag off, a signed event is acked and nothing is taken; a forged one is refused", async () => {
    deps = { ...deps, enabled: false };
    expect((await send(event())).status).toBe(200);
    expect(
      (await take(await signed(event(), { secret: "whsec_forged000000000000000000000000" })))
        .status,
    ).toBe(401);
    expect(store.inbound).toHaveLength(0);
    expect(store.events).toHaveLength(0);
    expect(store.contacts.size).toBe(0);
  });

  it("without the secret the route does not exist (404), whatever the flag", async () => {
    deps = { ...deps, key: undefined };
    expect((await send(event())).status).toBe(404);
    deps = { ...deps, enabled: false };
    expect((await send(event())).status).toBe(404);
    expect(store.inbound).toHaveLength(0);
  });

  it("an event for another channel of the account is acked and dropped", async () => {
    expect((await send(event({ channel_id: "ch_someotherline" }))).status).toBe(200);
    expect(store.inbound).toHaveLength(0);
    expect(lines.join("\n")).toContain("blooio_ignored");
  });
});

describe("only an iMessage from an E.164 sender is taken (D-162 readings 1 and 2)", () => {
  const dropped: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["an SMS to the line (spoofable with a customer's number)", { protocol: "sms" }],
    ["an RCS message to the line", { protocol: "rcs" }],
    ["an unresolved transport", { protocol: "pending" }],
    ["a group chat", { group: { group_id: "grp_test1", name: "Family" } }],
    ["a payload with no group key (fail closed)", { group: undefined }],
    ["an Apple ID email sender", { sender: "someone@icloud.com" }],
    ["a sender with a number inside other text", { sender: `tel:${NUMBER}` }],
    ["a number that is not E.164", { sender: "4165550123" }],
    ["a channel type other than Blooio's line", { channel_type: "twilio" }],
    ["an outbound message", { direction: "outbound", kind: "sent" }],
    ["a reaction", { message_type: "reaction" }],
    ["a sticker", { message_type: "sticker" }],
    ["an app bubble", { message_type: "imessage_app" }],
    ["a location", { message_type: "location" }],
    ["a message id outside the pattern", { message_id: "msg.test/1" }],
    ["a status event", {}, { type: "message.delivered" }],
    ["a typing event", {}, { type: "typing.started" }],
    ["a safety event", {}, { type: "safety.state_changed" }],
    ["another payload version", {}, { api_version: "2026-09-01" }],
  ];

  it.each(dropped)("%s: acked, nothing stored or published, no reply", async (_name, data, top) => {
    expect((await send(event(data, top))).status).toBe(200);
    expect(store.inbound).toHaveLength(0);
    expect(store.events).toHaveLength(0);
    expect(store.contacts.size).toBe(0);
    expect(store.outbound).toHaveLength(0);
  });

  it("names why: a drifted shape, an odd id or another channel type is a warning", async () => {
    await send(event({ channel_type: "twilio" }));
    await send(event({ message_id: "msg.test/1" }));
    // On our line and otherwise well formed, but its text is not text: the shape drifted.
    await send(event({ text: 5 }));
    const log = lines.join("\n");
    expect(log).toContain("other_channel_type");
    expect(log).toContain("bad_id");
    expect(lines.filter((l) => l.includes("invalid_payload") && l.includes("warn"))).toHaveLength(
      1,
    );
  });

  it("a stale signature is refused with its own reason, so a late retry can be seen", async () => {
    await take(await signed(event(), { timestamp: Math.floor(NOW / 1000) - 600 }));
    expect(lines.some((l) => l.includes("blooio_signature_refused") && l.includes('"stale"'))).toBe(
      true,
    );
  });

  it("logs a reason and a count, never the sender or the words", async () => {
    await send(event({ sender: "someone@icloud.com", text: "secret words 4821" }));
    await send(event({ protocol: "sms", text: "secret words 4821" }));
    const log = lines.join("\n");
    expect(log).toContain("blooio_ignored");
    expect(log).not.toContain("icloud");
    expect(log).not.toContain(NUMBER);
    expect(log).not.toContain("secret words");
  });

  it("a signed body that is not JSON, or not shaped as an event, is acked and dropped", async () => {
    expect((await send("not json")).status).toBe(200);
    expect(
      (await send(JSON.stringify({ type: "message.received", api_version: "2026-10-01" }))).status,
    ).toBe(200);
    expect(
      (await send(JSON.stringify({ type: "message.received", data: { text: 5 } }))).status,
    ).toBe(200);
    expect(store.inbound).toHaveLength(0);
  });
});

describe("the same pipeline as every channel", () => {
  it("a redelivered message is stored and published once", async () => {
    const body = event();
    await send(body);
    await send(body);
    expect(store.inbound).toHaveLength(1);
    expect(received()).toHaveLength(1);
  });

  it("an event key is the source and Blooio's own message id, unchanged", async () => {
    await send(event({ message_id: "msg_018f7b2a-1c3d" }));
    expect(store.events[0]?.idempotencyKey).toBe("blooio:msg_018f7b2a-1c3d:received");
    checkContracts();
  });

  it("a media message with no caption is published with empty text", async () => {
    await send(
      event({
        message_type: "media",
        text: null,
        attachments: [{ url: "https://bucket.blooio.com/a.jpeg" }],
      }),
    );
    expect(received()).toEqual([expect.objectContaining({ type: "media", textRedacted: "" })]);
  });

  it("the per-number rate limit applies as on every channel; STOP is never limited", async () => {
    deps = { ...deps, limiter: { limit: () => Promise.resolve({ success: false }) } };
    expect((await send(event())).status).toBe(200);
    expect(store.inbound).toHaveLength(0);
    await send(event({ text: "STOP" }));
    expect(ofType("messaging.opted_out")).toHaveLength(1);
  });

  it("masks a card number before anything is stored or published", async () => {
    await send(event({ text: "my card is 4242 4242 4242 4242 thanks" }));
    expect(store.inbound[0]?.textRedacted).not.toContain("4242 4242");
    expect(received()[0]?.["textRedacted"]).not.toContain("4242 4242");
    expect(received()[0]?.["redactions"]).toContain("card");
  });

  it("STOP opts the number out (no message.received, no reply); a strict START opts back in", async () => {
    await send(event({ text: "STOP" }));
    expect(ofType("messaging.opted_out")).toHaveLength(1);
    expect(received()).toHaveLength(0);
    expect(store.optOuts.size).toBe(1);
    expect(store.outbound).toHaveLength(0);
    await send(event({ text: "START" }));
    expect(ofType("messaging.opted_in")).toHaveLength(1);
    expect(store.optOuts.size).toBe(0);
    checkContracts();
  });

  it("a photo is published as type media, with its caption and no photo yet", async () => {
    await send(
      event({
        message_type: "media",
        text: "the box arrived crushed",
        attachments: [
          { url: "https://bucket.blooio.com/a/b.jpeg", media_type: "image/jpeg", size: 1000 },
        ],
      }),
    );
    expect(received()).toEqual([
      expect.objectContaining({
        type: "media",
        textRedacted: "the box arrived crushed",
        mediaRefs: [],
      }),
    ]);
    checkContracts();
  });

  it("answers 500 when the database fails, so Blooio delivers it again", async () => {
    store.failNext = "08006";
    expect((await send(event())).status).toBe(500);
    expect(store.inbound).toHaveLength(0);
  });
});

describe("receipts of our own sends on the line", () => {
  const sentRow = (providerMessageId: string) => {
    store.outbound.push({
      id: "00000000-0000-7000-8000-00000000d001",
      idempotencyKey: "line-receipt-key-0001",
      toE164: NUMBER,
      priority: "normal",
      textRedacted: "Your order is ready.",
      createdAt: new Date(NOW),
      status: "sent",
      channelRequested: "imessage",
      channelDelivered: "imessage",
      providerMessageId,
    });
  };
  const receipt = (type: string, data: Record<string, unknown> = {}) =>
    event(
      {
        message_id: "msg_out0001",
        direction: "outbound",
        kind: type.slice("message.".length),
        status: type.slice("message.".length),
        sender: LINE,
        recipient: NUMBER,
        ...data,
      },
      { type },
    );

  it("delivered: the row moves and message.delivered goes out once, channel imessage", async () => {
    sentRow("msg_out0001");
    await send(receipt("message.delivered"));
    await send(receipt("message.delivered"));
    await send(receipt("message.read"));
    expect(store.outbound[0]).toMatchObject({ status: "delivered", channelDelivered: "imessage" });
    expect(ofType("message.delivered").map((e) => e.data)).toEqual([
      { messageId: "00000000-0000-7000-8000-00000000d001", channel: "imessage" },
    ]);
    expect(store.inbound).toHaveLength(0);
    checkContracts();
  });

  it("read alone counts as delivered", async () => {
    sentRow("msg_out0001");
    await send(receipt("message.read"));
    expect(ofType("message.delivered")).toHaveLength(1);
  });

  it("failed: message.failed with Blooio's code only", async () => {
    sentRow("msg_out0001");
    await send(
      receipt("message.failed", {
        error: { code: "recipient_unreachable", message: `no ${NUMBER}` },
      }),
    );
    expect(ofType("message.failed").map((e) => e.data["error"])).toEqual([
      "blooio_recipient_unreachable",
    ]);
    expect(lines.join("\n")).not.toContain(NUMBER);
    checkContracts();
  });

  it("an iMessage Blooio itself delivered by SMS is recorded as sms, with its own log line", async () => {
    sentRow("msg_out0001");
    await send(receipt("message.delivered", { protocol: "sms" }));
    expect(store.outbound[0]).toMatchObject({ status: "delivered", channelDelivered: "sms" });
    expect(lines.join("\n")).toContain("imessage_fell_back_to_sms");
  });

  it("an iMessage Blooio delivered by RCS is recorded as rcs", async () => {
    sentRow("msg_out0001");
    await send(receipt("message.delivered", { protocol: "rcs" }));
    expect(store.outbound[0]).toMatchObject({ status: "delivered", channelDelivered: "rcs" });
  });

  it("a failure code outside the pattern is kept as blooio_failed; a drifted receipt is a warning", async () => {
    sentRow("msg_out0001");
    await send(receipt("message.failed", { error: { code: "Not A Code!" } }));
    expect(ofType("message.failed").map((e) => e.data["error"])).toEqual(["blooio_failed"]);
    await send(receipt("message.delivered", { message_id: 42 }));
    expect(lines.some((l) => l.includes("invalid_receipt") && l.includes("warn"))).toBe(true);
  });

  it("a receipt for another channel, or for no send of ours, changes nothing", async () => {
    sentRow("msg_out0001");
    await send(receipt("message.delivered", { channel_id: "ch_someotherline" }));
    await send(receipt("message.delivered", { message_id: "msg_notours" }));
    expect(store.outbound[0]?.status).toBe("sent");
    expect(store.events).toHaveLength(0);
  });

  it("with the flag off, receipts change nothing either", async () => {
    deps = { ...deps, enabled: false };
    sentRow("msg_out0001");
    await send(receipt("message.delivered"));
    expect(store.outbound[0]?.status).toBe("sent");
  });
});
