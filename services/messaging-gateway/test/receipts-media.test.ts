import { env } from "cloudflare:workers";
import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { storeMedia } from "../src/media";
import { publish, routes } from "../src/publisher";
import type { Fetch } from "../src/telnyx-send";
import { importPublicKey } from "../src/verify";
import { handleWebhook, phoneHash } from "../src/webhook";
import type { WebhookDeps } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY, FAKE_TELNYX_API_KEY, FAKE_TELNYX_PUBLIC_KEY } from "./fake-keys";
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

let store: MemoryStore;
let lines: string[];
let deps: WebhookDeps;

beforeEach(async () => {
  store = memoryStore();
  const captured = capturedLogger();
  lines = captured.lines;
  deps = {
    store,
    now: () => NOW,
    log: captured.logger,
    publicKey: await importPublicKey(FAKE_TELNYX_PUBLIC_KEY),
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    profileId: PROFILE_ID,
    media: mediaDeps(),
    ownNumbers: [OUR_NUMBER],
  };
});

const send = async (body: string) =>
  handleWebhook(deps, await signedRequest(body), "00000000-0000-7000-8000-000000000001");

const ofType = (type: string) => store.events.filter((e) => e.type === type);

function checkContracts(): void {
  for (const event of store.events) {
    const def = (messagingGatewayEvents as Record<string, EventDef | undefined>)[event.type];
    expect(def && parseEvent(def, event).ok, event.type).toBe(true);
  }
}

/** A receipt of one of our sends, as Telnyx's delivery-update reference shapes it. */
function receipt(
  eventType: "message.sent" | "message.finalized",
  id: string,
  status: string,
  type = "RCS",
  errors: unknown[] = [],
): string {
  return JSON.stringify({
    data: {
      record_type: "event",
      id: telnyxId(),
      event_type: eventType,
      payload: {
        id,
        direction: "outbound",
        type,
        to: [{ phone_number: NUMBER, status }],
        messaging_profile_id: PROFILE_ID,
        errors,
        text: "the real text we sent",
      },
    },
  });
}

const TOKEN = "00000000-0000-4000-8000-00000000f0f0";
/** One of our sends, recorded as src/outbound.ts records it. */
async function sent(providerMessageId: string) {
  const id = "00000000-0000-7000-8000-00000000f001";
  await store.tx(async (tx) => {
    await tx.claimSend(
      {
        id,
        idempotencyKey: "send-key-receipt",
        toE164: NUMBER,
        priority: "normal",
        textRedacted: "masked",
        createdAt: new Date(NOW),
      },
      new Date(NOW),
      TOKEN,
    );
    await tx.finishSend(id, TOKEN, {
      status: "sent",
      channelRequested: "rcs",
      channelDelivered: "rcs",
      providerMessageId,
      at: new Date(NOW),
    });
  });
  return id;
}

describe("status webhooks (message.sent, message.finalized)", () => {
  it("record the channel that delivered and publish message.delivered once", async () => {
    const id = await sent("tx-out-1");
    expect((await send(receipt("message.sent", "tx-out-1", "sent", "SMS"))).status).toBe(200);
    expect(store.outbound[0]).toMatchObject({ status: "sent", channelDelivered: "sms" });
    const finalized = receipt("message.finalized", "tx-out-1", "delivered", "SMS");
    expect((await send(finalized)).status).toBe(200);
    expect((await send(finalized)).status).toBe(200);
    expect(store.outbound[0]).toMatchObject({ status: "delivered", channelDelivered: "sms" });
    expect(ofType("message.delivered").map((e) => e.data)).toEqual([
      { messageId: id, channel: "sms" },
    ]);
    // Never read as a person's message, never stored as one.
    expect(store.inbound).toHaveLength(0);
    expect(ofType("message.received")).toHaveLength(0);
    expect(JSON.stringify(store)).not.toContain("the real text we sent");
    checkContracts();
  });

  it("a failure publishes message.failed with the code; a receipt's 40300 is no opt-out", async () => {
    const id = await sent("tx-out-2");
    await send(
      receipt("message.finalized", "tx-out-2", "delivery_failed", "SMS", [
        { code: "40300", detail: `${NUMBER} blocked` },
      ]),
    );
    expect(ofType("message.failed").map((e) => e.data)).toEqual([
      { messageId: id, error: "telnyx_40300" },
    ]);
    expect(store.optOuts.has(await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER))).toBe(false);
    // A late "delivered" never moves a final status back.
    await send(receipt("message.finalized", "tx-out-2", "delivered"));
    expect(store.outbound[0]?.status).toBe("failed");
    expect(ofType("message.delivered")).toHaveLength(0);
    checkContracts();
  });

  it("a receipt for a message that is not ours, or a read receipt, is acked and changes nothing", async () => {
    expect((await send(receipt("message.finalized", "tx-unknown", "delivered"))).status).toBe(200);
    expect((await send(receipt("message.sent", "tx-unknown", "read"))).status).toBe(200);
    expect(store.events).toHaveLength(0);
    expect(lines.join("\n")).not.toContain("2045550123");
  });
});

describe("the routing record (contact_channels)", () => {
  it("every stored message but an opt-out word records its channel; WhatsApp opens the window", async () => {
    await send(
      inbound({ type: "WHATSAPP", text: undefined, body: { type: "text", text: { body: "hi" } } }),
    );
    expect(store.contacts.get(NUMBER)).toEqual({
      lastInboundChannel: "whatsapp",
      lastInboundAt: new Date(NOW),
      whatsappWindowExpiresAt: new Date(NOW + 24 * 3600 * 1000),
    });
    await send(inbound({ type: "SMS", text: "STOP" }));
    expect(store.contacts.get(NUMBER)?.lastInboundChannel).toBe("whatsapp");
    await send(inbound({ type: "SMS", text: "START" }));
    expect(store.contacts.get(NUMBER)?.lastInboundChannel).toBe("sms");
  });

  it("reads RCS text where Telnyx's RCS guide puts it (body.text, a string)", async () => {
    await send(inbound({ type: "RCS", text: undefined, body: { text: "rcs words" } }));
    expect(ofType("message.received")[0]?.data["textRedacted"]).toBe("rcs words");
  });
});

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

/** Telnyx-hosted media stand-in: answers per URL; records which URLs got the key. */
function mediaHost(files: Record<string, { body: Uint8Array; type: string }>) {
  const asked: { url: string; auth: string | null }[] = [];
  const fetcher: Fetch = (url, init) => {
    asked.push({ url, auth: new Headers(init.headers).get("authorization") });
    const file = files[url];
    return Promise.resolve(
      file === undefined
        ? new Response("no", { status: 404 })
        : new Response(file.body, { headers: { "content-type": file.type } }),
    );
  };
  return { asked, fetcher };
}

describe("media to R2 (private), keys only", () => {
  it("copies an MMS photo into R2 and publishes its key, never the provider URL", async () => {
    const url = "https://media.telnyx.com/fake/photo.jpg";
    const host = mediaHost({ [url]: { body: JPEG, type: "image/jpeg" } });
    deps.media = {
      bucket: env.MEDIA_BUCKET,
      fetch: host.fetcher,
      apiKey: FAKE_TELNYX_API_KEY,
      ourNumber: OUR_NUMBER,
      log: deps.log,
    };
    const body = inbound({
      type: "MMS",
      text: "my list",
      media: [{ url, content_type: "image/jpeg", size: JPEG.byteLength }],
    });
    await send(body);
    const providerId = (JSON.parse(body) as { data: { payload: { id: string } } }).data.payload.id;
    const key = `inbound/${providerId}/0`;
    expect(ofType("message.received")[0]?.data["mediaRefs"]).toEqual([key]);
    expect(store.inbound[0]?.mediaKeys).toEqual([key]);
    const object = await env.MEDIA_BUCKET.get(key);
    expect(new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(JPEG);
    expect(object?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(JSON.stringify(store)).not.toContain("media.telnyx.com");
    // A media host never gets the key (review M3).
    expect(host.asked).toEqual([{ url, auth: null }]);
    checkContracts();
  });

  it("fetches only from Telnyx's hosts over https; refuses non-photos, fakes and large files", async () => {
    const files = {
      "https://media.telnyx.com/a.pdf": {
        body: new Uint8Array([0x25, 0x50]),
        type: "application/pdf",
      },
      "https://media.telnyx.com/fake.jpg": {
        body: new Uint8Array([0x3c, 0x68, 0x74, 0x6d]),
        type: "image/jpeg",
      },
      "https://media.telnyx.com/big.jpg": {
        body: new Uint8Array(5 * 1024 * 1024 + 1).fill(0xff),
        type: "image/jpeg",
      },
    };
    const host = mediaHost(files);
    const warnings: unknown[] = [];
    const keys = await storeMedia(
      [
        { url: "https://evil.example/x.jpg" },
        { url: "http://media.telnyx.com/x.jpg" },
        { url: "https://media.telnyx.com.evil.example/x.jpg" },
        { url: "https://media.telnyx.com/a.pdf" },
        { url: "https://media.telnyx.com/fake.jpg" },
        { url: "https://media.telnyx.com/big.jpg" },
        { url: "https://media.telnyx.com/v.mp4", contentType: "video/mp4" },
        { url: "https://media.telnyx.com/huge.jpg", size: 6 * 1024 * 1024 },
      ],
      "tx-media-1",
      mediaDeps({ fetch: host.fetcher, log: { warn: (_m, f) => warnings.push(f) } }),
    );
    expect(keys).toEqual([]);
    // Only Telnyx's https hosts were ever asked (and so given the key).
    expect(host.asked.map((a) => a.url)).toEqual([
      "https://media.telnyx.com/a.pdf",
      "https://media.telnyx.com/fake.jpg",
      "https://media.telnyx.com/big.jpg",
    ]);
    expect(warnings).toHaveLength(8);
  });

  it("a WhatsApp photo without a URL is fetched by its media id from Telnyx", async () => {
    const byId = `https://api.telnyx.com/v2/whatsapp/media/${encodeURIComponent(OUR_NUMBER)}/1330663939258924`;
    const host = mediaHost({ [byId]: { body: JPEG, type: "image/jpeg" } });
    const media = mediaDeps({ fetch: host.fetcher });
    deps.media = media;
    await send(
      inbound({
        type: "WHATSAPP",
        text: undefined,
        body: {
          type: "image",
          image: { id: "1330663939258924", mime_type: "image/jpeg", caption: "list" },
        },
      }),
    );
    const data = ofType("message.received")[0]?.data;
    expect(data?.["type"]).toBe("media");
    expect(data?.["textRedacted"]).toBe("list");
    expect((data?.["mediaRefs"] as string[]).length).toBe(1);
    expect(media.bucket.objects.size).toBe(1);
  });
});

describe("the outbox publisher", () => {
  it("routes each event to every consumer the contract lists; a missing queue sends none", () => {
    const q = (name: string) => ({ name, send: () => Promise.resolve() });
    const all = {
      TO_AGENT_ORCHESTRATOR: q("agent"),
      TO_ANALYTICS: q("analytics"),
      TO_AUTH_SECURITY: q("auth"),
      TO_NOTIFICATION: q("notify"),
      TO_ORDER_BOOKING: q("orders"),
      TO_USER_SERVICE: q("users"),
    };
    const names = (r: ReturnType<typeof routes>, type: string) =>
      (r[type] ?? []).map((x) => (x as unknown as { name: string }).name);
    const r = routes(all);
    expect(names(r, "message.received")).toEqual(["agent", "analytics"]);
    expect(names(r, "messaging.opted_out")).toEqual(["users", "notify", "agent", "orders"]);
    expect(names(r, "security.secret_exposed")).toEqual(["auth", "agent"]);
    expect(r["message.send"]).toBeUndefined();
    // Slice 6: the erasure answer goes to user-service alone (privacy events, D-119).
    expect(names(r, "privacy.erasure_completed")).toEqual(["users"]);
    expect(r["user.closed"]).toBeUndefined();
    const { TO_ANALYTICS: _gone, ...partial } = all;
    expect(names(routes(partial), "message.received")).toEqual([]);
    expect(names(routes(partial), "message.delivered")).toEqual(["agent", "notify"]);
  });

  it("deletes each row once published, so no live va: token lingers; keeps what failed", async () => {
    await send(
      inbound({
        type: "WHATSAPP",
        text: undefined,
        body: {
          type: "interactive",
          interactive: {
            type: "button_reply",
            button_reply: { id: "va:LIVETOKENLIVETOKEN0000", title: "Accept" },
          },
        },
      }),
    );
    await send(inbound({ text: "STOP", from: { phone_number: "+12045550124" } }));
    const memory = createMemoryDb(() => NOW);
    for (const event of store.events) {
      await memory.db.transaction((tx) => memory.outbox.insert(tx, event));
    }
    const got: { queue: string; type: string; body: string }[] = [];
    const queue = (name: string) => ({
      send: (body: unknown) => {
        got.push({
          queue: name,
          type: (body as { type: string }).type,
          body: JSON.stringify(body),
        });
        return Promise.resolve();
      },
    });
    // order-booking's queue missing: the opt-out stays in the outbox, the message goes.
    const result = await publish(
      memory.db,
      {
        TO_AGENT_ORCHESTRATOR: queue("agent"),
        TO_ANALYTICS: queue("analytics"),
        TO_NOTIFICATION: queue("notify"),
        TO_USER_SERVICE: queue("users"),
        TO_AUTH_SECURITY: queue("auth"),
      },
      memory.outbox,
    );
    expect(result).toEqual({ sent: 1, failed: 1 });
    expect(got.map((g) => [g.queue, g.type])).toEqual([
      ["agent", "message.received"],
      ["analytics", "message.received"],
    ]);
    expect(got[0]?.body).toContain("va:LIVETOKENLIVETOKEN0000");
    const left = memory.rows();
    expect(left.map((row) => row.envelope.type)).toEqual(["messaging.opted_out"]);
    expect(left[0]?.lastError).toBe("NO_ROUTE");
    expect(JSON.stringify(left)).not.toContain("LIVETOKEN");
  });
});
