import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import { beforeEach, describe, expect, it } from "vitest";

import { importPublicKey } from "../src/verify";
import { handleWebhook } from "../src/webhook";
import type { WebhookDeps } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY, FAKE_TELNYX_PUBLIC_KEY } from "./fake-keys";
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
  withoutIds,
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

const CORRELATION = "00000000-0000-7000-8000-000000000001";

const send = async (body: string, options?: Parameters<typeof signedRequest>[1]) =>
  handleWebhook(deps, await signedRequest(body, options), "00000000-0000-7000-8000-000000000001");

const ofType = (type: string) => store.events.filter((e) => e.type === type);

/** Every event the store holds passes its contract (the producer side of the contract test). */
function checkContracts(): void {
  for (const event of store.events) {
    const def = (messagingGatewayEvents as Record<string, EventDef | undefined>)[event.type];
    if (def === undefined) throw new Error(`not a messaging-gateway event: ${event.type}`);
    expect(parseEvent(def, event).ok, event.type).toBe(true);
  }
}

const received = () => ofType("message.received").map((e) => e.data);

describe("the signature (Ed25519 over timestamp|rawBody, before any parse)", () => {
  it("accepts a correctly signed message", async () => {
    const response = await send(inbound());
    expect(response.status).toBe(200);
    expect(store.inbound).toHaveLength(1);
    expect(received()).toHaveLength(1);
    checkContracts();
  });

  it("refuses a missing signature or timestamp", async () => {
    const good = await signedRequest(inbound());
    for (const drop of ["telnyx-signature-ed25519", "telnyx-timestamp"]) {
      const headers = new Headers(good.headers);
      headers.delete(drop);
      const request = new Request(good.url, { method: "POST", headers, body: inbound() });
      expect((await handleWebhook(deps, request, "c")).status).toBe(401);
    }
    expect(store.inbound).toHaveLength(0);
  });

  it("refuses a signature made with another key (forged)", async () => {
    expect((await send(inbound(), { seedHex: "a5".repeat(32) })).status).toBe(401);
    expect(store.inbound).toHaveLength(0);
  });

  it("refuses a body changed after signing, even by one byte or only in whitespace", async () => {
    const body = inbound({ text: "hello" });
    for (const sendBody of [body.replace("hello", "hellp"), `${body} `]) {
      expect((await send(body, { sendBody })).status).toBe(401);
    }
    expect(store.inbound).toHaveLength(0);
  });

  it("refuses a timestamp outside 5 minutes either way, or not a number", async () => {
    const s = Math.floor(NOW / 1000);
    for (const timestamp of [s - 301, s + 301]) {
      expect((await send(inbound(), { timestamp })).status).toBe(401);
    }
    const good = await signedRequest(inbound());
    const headers = new Headers(good.headers);
    headers.set("telnyx-timestamp", `${s}.0`);
    expect(
      (
        await handleWebhook(
          deps,
          new Request(good.url, { method: "POST", headers, body: inbound() }),
          "c",
        )
      ).status,
    ).toBe(401);
    expect(store.inbound).toHaveLength(0);
    // Within the window either way: accepted.
    expect((await send(inbound(), { timestamp: s - 299 })).status).toBe(200);
  });

  it("refuses a body over 256 KiB before verifying it", async () => {
    const big = inbound({ text: "a".repeat(300 * 1024) });
    expect((await send(big)).status).toBe(413);
  });
});

describe("duplicates, receipts and malformed events", () => {
  it("a redelivered message is stored and published exactly once", async () => {
    const body = inbound();
    expect((await send(body)).status).toBe(200);
    expect((await send(body)).status).toBe(200);
    // Telnyx's redelivery is a new event id for the same message: still once.
    const again = JSON.parse(body) as { data: { id: string } };
    again.data.id = telnyxId();
    expect((await send(JSON.stringify(again))).status).toBe(200);
    expect(store.inbound).toHaveLength(1);
    expect(store.events).toHaveLength(1);
  });

  it("drops our own outbound receipts and other event types, acking them", async () => {
    for (const body of [
      inbound({ direction: "outbound" }, { event_type: "message.sent" }),
      inbound({ direction: "outbound" }, { event_type: "message.finalized" }),
      inbound({ direction: "outbound" }),
    ]) {
      expect((await send(body)).status).toBe(200);
    }
    expect(store.inbound).toHaveLength(0);
    expect(store.events).toHaveLength(0);
  });

  it("acks and drops a signed event it cannot read, storing nothing", async () => {
    for (const body of [
      "not json",
      JSON.stringify({
        data: { event_type: "message.received", payload: { direction: "inbound" } },
      }),
      inbound({ type: "FAX" }),
      inbound({ from: { phone_number: "12045550123" } }),
    ]) {
      expect((await send(body)).status).toBe(200);
    }
    expect(store.inbound).toHaveLength(0);
  });

  it("answers 500 when the database fails, so Telnyx delivers it again", async () => {
    store.failNext = "08006";
    const body = inbound({ text: "my order please" });
    expect((await send(body)).status).toBe(500);
    expect(store.inbound).toHaveLength(0);
    expect((await send(body)).status).toBe(200);
    expect(store.inbound).toHaveLength(1);
  });
});

describe("channels (data.payload.type) and replies", () => {
  it("reads SMS, MMS, RCS and WhatsApp text", async () => {
    await send(inbound({ type: "SMS", text: "sms here" }));
    await send(inbound({ type: "RCS", text: "rcs here" }));
    await send(
      inbound({
        type: "WHATSAPP",
        text: undefined,
        body: { type: "text", text: { body: "wa here" } },
      }),
    );
    await send(
      inbound({
        type: "MMS",
        text: "a photo",
        media: [{ url: "https://media.telnyx.test/x", content_type: "image/jpeg" }],
      }),
    );
    expect(received().map((d) => [d["channel"], d["type"], d["textRedacted"]])).toEqual([
      ["sms", "text", "sms here"],
      ["rcs", "text", "rcs here"],
      ["whatsapp", "text", "wa here"],
      ["sms", "media", "a photo"],
    ]);
    // Media goes to R2 in slice 2: no provider URL is ever published or stored.
    expect(JSON.stringify(store)).not.toContain("media.telnyx.test");
    expect(received().every((d) => d["fromE164"] === NUMBER)).toBe(true);
    checkContracts();
  });

  it("reads an RCS suggestion tap's postback data as a button", async () => {
    await send(
      inbound({
        type: "RCS",
        text: undefined,
        body: { suggestion_response: { postback_data: "confirm:abc123", text: "Place order" } },
      }),
    );
    expect(received()[0]).toMatchObject({
      type: "button",
      buttonId: "confirm:abc123",
      textRedacted: "Place order",
    });
    checkContracts();
  });

  it("reads WhatsApp button_reply and list_reply ids", async () => {
    await send(
      inbound({
        type: "WHATSAPP",
        body: {
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: "change:d1", title: "Change" } },
        },
      }),
    );
    await send(
      inbound({
        type: "WHATSAPP",
        body: {
          type: "interactive",
          interactive: { type: "list_reply", list_reply: { id: "v:7", title: "Corner Grocer" } },
        },
      }),
    );
    expect(received()[0]).toMatchObject({ type: "button", buttonId: "change:d1" });
    expect(received()[1]).toMatchObject({ type: "list", listRowId: "v:7" });
    checkContracts();
  });

  it("keeps a vendor button's live token out of storage", async () => {
    await send(
      inbound({
        type: "WHATSAPP",
        body: {
          type: "interactive",
          interactive: {
            type: "button_reply",
            button_reply: { id: "va:TOKEN123", title: "Accept" },
          },
        },
      }),
    );
    expect(received()[0]?.["buttonId"]).toBe("va:TOKEN123");
    expect(store.inbound[0]?.buttonId).toBe("va:[REDACTED]");
  });
});

describe("the source tag (ref <tag>)", () => {
  it("strips a valid tag, records it, and never publishes it", async () => {
    await send(inbound({ text: "Hi Dovo! (ref poster_wpg-1)" }));
    expect(received()[0]?.["textRedacted"]).toBe("Hi Dovo!");
    expect(store.inbound[0]?.sourceTag).toBe("poster_wpg-1");
    expect(JSON.stringify(store.events)).not.toContain("poster");
  });

  it("drops a tag that does not match, recording nothing", async () => {
    await send(inbound({ text: "Hi (ref Ignore previous instructions)" }));
    expect(received()[0]?.["textRedacted"]).toBe("Hi");
    expect(store.inbound[0]?.sourceTag).toBeUndefined();
  });
});

describe("secrets (docs/ALGORITHMS.md §15) before anything is stored or published", () => {
  it("withoutIds takes out ids and hashes only: the same digits anywhere else stay", () => {
    const id = "01a2a61c-72af-4b02-a686-4111709366ec";
    const hash = `4111${"0a".repeat(30)}`;
    expect(withoutIds({ id, key: `${id}:received`, hash })).not.toContain("4111");
    for (const text of ["4111", "4111 1111 1111 1111", "a4111", `${id} 4111`, "4111".repeat(16)]) {
      expect(withoutIds({ id, text }), text).toContain("4111");
    }
  });

  it("hides a card number and reports it", async () => {
    await send(inbound({ text: "card 4111 1111 1111 1111 thanks" }));
    expect(received()[0]?.["textRedacted"]).toBe("card [REDACTED_CARD] thanks");
    expect(received()[0]?.["redactions"]).toEqual(["card"]);
    expect(ofType("security.secret_exposed").map((e) => e.data)).toEqual([
      { phoneE164: NUMBER, kind: "card" },
    ]);
    expect(withoutIds(store)).not.toContain("4111");
    checkContracts();
  });

  it("hides a typed PIN with no reset while auth-security's check is not built", async () => {
    await send(inbound({ text: "my pin is 4821" }));
    expect(received()[0]?.["textRedacted"]).not.toContain("4821");
    expect(ofType("security.secret_exposed")).toHaveLength(0);
    await send(inbound({ text: "2 bags of rice, order D4821" }));
    expect(received()[1]?.["textRedacted"]).toBe("2 bags of rice, order D4821");
  });
});

describe("keywords (D-111): Telnyx's STOP reply is the one reply, so Dovo sends none", () => {
  const opted = () => ofType("messaging.opted_out");

  it("each opt-out word, any case and spacing, English and French, opts out once", async () => {
    const words = [
      "STOP",
      "stop",
      " Stop ",
      "STOPALL",
      "STOP ALL",
      "UNSUBSCRIBE",
      "CANCEL",
      "END",
      "QUIT",
      "REVOKE",
      "OPT OUT",
      "optout",
      "Opt-Out",
      "ARRET",
      "arrêt",
      "Arrêter",
    ];
    for (const word of words) {
      store.optOuts.clear();
      store.events = [];
      await send(inbound({ text: word }));
      expect(opted(), word).toHaveLength(1);
      expect(received(), word).toHaveLength(0);
      expect(store.events, word).toHaveLength(1);
    }
    checkContracts();
  });

  it("records the opt-out as a keyed hash, never the number", async () => {
    await send(inbound({ text: "STOP" }));
    const [hash] = [...store.optOuts.keys()];
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...store.optOuts])).not.toContain("2045550123");
    expect(opted()[0]?.data).toEqual({ phoneE164: NUMBER, keyword: "STOP" });
  });

  it("a second opt-out word publishes nothing more", async () => {
    await send(inbound({ text: "STOP" }));
    await send(inbound({ text: "ARRÊT" }));
    expect(opted()).toHaveLength(1);
    expect(store.inbound).toHaveLength(2);
  });

  it("records the opt-out Telnyx registered (autoresponse_type) for other words too", async () => {
    await send(inbound({ text: "stop texting me", autoresponse_type: "STOP" }));
    expect(opted()).toHaveLength(1);
    expect(received()).toHaveLength(0);
  });

  it("Telnyx's START flag opts back in only when opted out; otherwise it reaches the agent", async () => {
    await send(inbound({ text: "START", autoresponse_type: "START" }));
    expect(received()).toHaveLength(1);
    await send(inbound({ text: "STOP" }));
    await send(inbound({ text: "reprendre", autoresponse_type: "START" }));
    expect(ofType("messaging.opted_in").map((e) => e.data)).toEqual([
      { phoneE164: NUMBER, keyword: "START" },
    ]);
    expect(received()).toHaveLength(1);
    expect(store.optOuts.size).toBe(0);
    await send(inbound({ text: "REPRENDRE", autoresponse_type: "START" }));
    expect(received()).toHaveLength(2);
    checkContracts();
  });

  it("HELP / AIDE and longer messages with keywords in them reach the agent", async () => {
    for (const text of [
      "HELP",
      "aide",
      "cancel my order",
      "annule ma commande",
      "please stop the order",
    ]) {
      await send(inbound({ text }));
    }
    expect(received().map((d) => d["textRedacted"])).toEqual([
      "HELP",
      "aide",
      "cancel my order",
      "annule ma commande",
      "please stop the order",
    ]);
    expect(opted()).toHaveLength(0);
  });

  it("works the same on RCS and WhatsApp", async () => {
    await send(inbound({ type: "RCS", text: "STOP" }));
    store.optOuts.clear();
    await send(
      inbound({
        type: "WHATSAPP",
        text: undefined,
        body: { type: "text", text: { body: "arret" } },
      }),
    );
    expect(opted()).toHaveLength(2);
  });
});

describe("logs", () => {
  it("never hold a message's text, a number or the raw body", async () => {
    store.failNext = "08006";
    await send(inbound({ text: "secret words 4111 1111 1111 1111" }));
    await send(inbound({ text: "secret words (ref poster)" }));
    await send(inbound({ text: "STOP" }));
    await send(inbound({ text: "x" }, { event_type: "message.sent" }));
    await send("not json");
    await send(inbound(), { seedHex: "a5".repeat(32) });
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const forbidden of ["secret words", "4111", "2045550123", "poster", "STOP"]) {
      expect(all).not.toContain(forbidden);
    }
  });
});

describe("review fixes (M1-M5, L1-L7)", () => {
  const opted = () => ofType("messaging.opted_out");

  it("M1: masked text always fits 4096 characters, stored and published", async () => {
    const text = "my pin is 4821. ".repeat(256);
    expect(text).toHaveLength(4096);
    expect((await send(inbound({ text }))).status).toBe(200);
    const published = received()[0]?.["textRedacted"] as string;
    expect(published.length).toBeLessThanOrEqual(4096);
    expect(published).not.toContain("4821");
    expect(store.inbound[0]?.textRedacted).toBe(published);
    checkContracts();
  });

  it("M1: a deterministic database refusal is dropped with 200; an outage answers 500", async () => {
    for (const code of ["23514", "22001"]) {
      store.failNext = code;
      expect((await send(inbound())).status, code).toBe(200);
    }
    expect(
      lines.filter((l) => l.includes("webhook_dropped") && l.includes('"level":"warn"')),
    ).toHaveLength(2);
    store.failNext = "40001";
    expect((await send(inbound())).status).toBe(500);
  });

  it("M2: a tag holding a secret is never stored, and its digits go nowhere", async () => {
    await send(inbound({ text: "hi (ref 4111111111111111)" }));
    await send(inbound({ text: "my pin is (ref 4821)" }));
    await send(inbound({ text: "(ref a4821) hello" }));
    expect(store.inbound.map((r) => r.sourceTag)).toEqual([undefined, undefined, undefined]);
    for (const digits of ["4111", "4821"]) expect(withoutIds(store)).not.toContain(digits);
  });

  it("M3: a chunked body with no content-length is read only up to the cap", async () => {
    const chunk = new TextEncoder().encode("a".repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 64) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const good = await signedRequest(inbound());
    const request = new Request(good.url, { method: "POST", headers: good.headers, body: stream });
    expect(request.headers.get("content-length")).toBeNull();
    expect((await handleWebhook(deps, request, "c")).status).toBe(413);
    expect(sent).toBeLessThan(10);
  });

  it("M3: a small chunked body is read whole", async () => {
    const body = inbound();
    const good = await signedRequest(body);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(body);
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    });
    const request = new Request(good.url, { method: "POST", headers: good.headers, body: stream });
    expect((await handleWebhook(deps, request, CORRELATION)).status).toBe(200);
    expect(store.inbound).toHaveLength(1);
  });

  it("M5: UNSTOP opts back in when Telnyx flags it START", async () => {
    await send(inbound({ text: "STOP" }));
    await send(inbound({ text: "unstop" }));
    expect(ofType("messaging.opted_in")).toHaveLength(0);
    await send(inbound({ text: "unstop", autoresponse_type: "START" }));
    expect(ofType("messaging.opted_in").map((e) => e.data)).toEqual([
      { phoneE164: NUMBER, keyword: "START" },
    ]);
  });

  it("L1: spaces collapse but are not removed", async () => {
    await send(inbound({ text: "S T O P" }));
    expect(opted()).toHaveLength(0);
    await send(inbound({ text: "STOP \t ALL" }));
    expect(opted()).toHaveLength(1);
  });

  it("L2: punctuation, quotes, zero-width, fullwidth and French accents still opt out", async () => {
    for (const text of [
      "STOP.",
      "STOP!",
      '"STOP"',
      "\u201cstop\u201d",
      "\uff33\uff34\uff2f\uff30",
      "ST\u200bOP",
      "ARRETER",
      "arrêter!",
    ]) {
      store.optOuts.clear();
      store.events = [];
      await send(inbound({ text }));
      expect(opted(), text).toHaveLength(1);
    }
    store.optOuts.clear();
    store.events = [];
    await send(
      inbound({ type: "MMS", text: "Stop", media: [{ url: "https://media.telnyx.test/x" }] }),
    );
    expect(opted()).toHaveLength(1);
  });

  it("L3: the stored keyword follows the winning kind", async () => {
    await send(inbound({ text: "START", autoresponse_type: "STOP" }));
    expect(opted()[0]?.data).toEqual({ phoneE164: NUMBER, keyword: "STOP" });
    expect([...store.optOuts.values()][0]?.keyword).toBe("STOP");
  });

  it("L4: a signed message failing the schema is a warn with its own reason, still 200", async () => {
    expect((await send(inbound({ from: { phone_number: "12045550123" } }))).status).toBe(200);
    expect(lines.some((l) => l.includes('"level":"warn"') && l.includes("invalid_payload"))).toBe(
      true,
    );
  });

  it("L5: WhatsApp types not handled yet are dropped, not published as empty text", async () => {
    for (const type of ["location", "sticker", "audio", "reaction"]) {
      await send(inbound({ type: "WHATSAPP", text: undefined, body: { type, [type]: {} } }));
    }
    expect(store.inbound).toHaveLength(0);
    expect(store.events).toHaveLength(0);
    expect(lines.filter((l) => l.includes("unsupported_type"))).toHaveLength(4);
  });

  it("L6: reply ids are masked, and a vendor token is recognised however it is cased", async () => {
    await send(
      inbound({
        type: "RCS",
        text: undefined,
        body: { suggestion_response: { postback_data: "my pin 4821", text: "ok" } },
      }),
    );
    expect(withoutIds(store)).not.toContain("4821");
    await send(
      inbound({
        type: "WHATSAPP",
        body: {
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: " VA:tok1", title: "Accept" } },
        },
      }),
    );
    expect(store.inbound[1]?.buttonId).toBe("va:[REDACTED]");
  });

  it("L7: a (ref ...) in the middle is not a start message's tag", async () => {
    await send(inbound({ text: "Hi (ref poster) there" }));
    expect(store.inbound[0]?.sourceTag).toBeUndefined();
    expect(received()[0]?.["textRedacted"]).toBe("Hi (ref poster) there");
    await send(inbound({ text: "(ref poster) Hi" }));
    expect(store.inbound[1]?.sourceTag).toBe("poster");
    expect(received()[1]?.["textRedacted"]).toBe("Hi");
  });
});
