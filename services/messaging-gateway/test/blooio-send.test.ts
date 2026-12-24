import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import { beforeEach, describe, expect, it } from "vitest";

import { blooioSender } from "../src/blooio-send";
import type { LineSender } from "../src/blooio-send";
import { handleSend, route } from "../src/outbound";
import type { SendDeps } from "../src/outbound";
import type { Sender, SendOutcome } from "../src/telnyx-send";
import { phoneHash } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY } from "./fake-keys";
import { asWorkerd, capturedLogger, memoryStore, NOW, NUMBER, OUR_NUMBER } from "./helpers";
import type { MemoryStore } from "./helpers";

/**
 * Sending on the Blooio iMessage line (D-162 reading 3): only to a number whose last message came
 * from the line, with the flag on; any refusal falls back to Telnyx's RCS with SMS fallback and is
 * never dropped; a number opted out on our record gets nothing on the line.
 */
const KEY = "fake-blooio-line-key-0000000000";
const CHANNEL = "ch_test0000line";
const LINK = "https://heydovo.com/l/abcdefghijABCDEFGHIJ0123456789_-abcdefghijk";
const ID = "00000000-0000-7000-8000-00000000b001";

describe("the Blooio sender (src/blooio-send.ts)", () => {
  interface Seen {
    url: string;
    init: RequestInit;
  }
  const answering = (status: number, body: unknown) => {
    const seen: Seen[] = [];
    const fetcher = asWorkerd((url, init) => {
      seen.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    });
    return { seen, line: blooioSender({ apiKey: KEY, channelId: CHANNEL }, fetcher) };
  };

  it("posts the plain text, link included, from our channel to the number, with our id as Blooio's idempotency key", async () => {
    const { seen, line } = answering(201, { id: "msg_out0001", status: "queued" });
    const outcome = await line.imessage(
      { to: NUMBER, text: "Your summary.", linkButton: { label: "Approve", url: LINK } },
      ID,
    );
    expect(outcome).toEqual({ ok: true, providerMessageId: "msg_out0001", channel: "imessage" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.blooio.com/v4/messages");
    const headers = new Headers(seen[0]?.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("idempotency-key")).toBe(ID);
    expect(seen[0]?.init.redirect).toBe("manual");
    expect(JSON.parse(seen[0]?.init.body as string)).toEqual({
      from: CHANNEL,
      to: NUMBER,
      text: `Your summary.\nApprove: ${LINK}`,
    });
  });

  it("a refusal (4xx, Blooio's safety or conversation limits included) is final, with Blooio's code only", async () => {
    for (const [status, code] of [
      [429, "conversation_awaiting_reply"],
      [403, "safety_reply_only"],
      [422, "no_reachable_channel"],
    ] as const) {
      const { line } = answering(status, { error: { code, message: `about ${NUMBER}` } });
      expect(await line.imessage({ to: NUMBER, text: "Hi" }, ID)).toEqual({
        ok: false,
        code,
        transient: false,
      });
    }
    const { line } = answering(401, { error: "nope" });
    expect(await line.imessage({ to: NUMBER, text: "Hi" }, ID)).toEqual({
      ok: false,
      code: "http_401",
      transient: false,
    });
  });

  it("Blooio's own opt-out refusal is a STOP: never a fallback", async () => {
    const { line } = answering(409, { error: { code: "recipient_opted_out" } });
    expect(await line.imessage({ to: NUMBER, text: "Hi" }, ID)).toEqual({
      ok: false,
      code: "recipient_opted_out",
      transient: false,
      stop: true,
    });
  });

  it("no answer or a 5xx is worth another try (the same idempotency key makes it safe)", async () => {
    const { line } = answering(503, {});
    expect(await line.imessage({ to: NUMBER, text: "Hi" }, ID)).toMatchObject({
      ok: false,
      transient: true,
    });
    const down = blooioSender({ apiKey: KEY, channelId: CHANNEL }, () =>
      Promise.reject(new Error("connection lost")),
    );
    expect(await down.imessage({ to: NUMBER, text: "Hi" }, ID)).toMatchObject({
      ok: false,
      code: "network",
      transient: true,
    });
  });

  it("a 2xx without a readable message id is sent (Blooio took it), never sent again", async () => {
    const { line } = answering(200, { status: "queued" });
    expect(await line.imessage({ to: NUMBER, text: "Hi" }, ID)).toEqual({
      ok: true,
      channel: "imessage",
    });
  });
});

describe("routing onto the line (route)", () => {
  const T = {};
  const onLine = { lastInboundChannel: "imessage" as const, lastInboundAt: new Date(NOW) };
  const onSms = { lastInboundChannel: "sms" as const, lastInboundAt: new Date(NOW) };

  it("a number whose last message came from the line: the line, then Telnyx", () => {
    expect(route({}, onLine, NOW, T, true)).toEqual({
      requested: "imessage",
      steps: [{ kind: "imessage" }, { kind: "text" }],
    });
  });

  it("with the line off, the same number goes by Telnyx (RCS with SMS fallback)", () => {
    expect(route({}, onLine, NOW, T, false)).toEqual({
      requested: "rcs",
      steps: [{ kind: "text" }],
    });
  });

  it("asking for imessage for a number that last wrote elsewhere routes as if no channel were named", () => {
    expect(route({ channel: "imessage" }, onSms, NOW, T, true).requested).toBe("sms");
    expect(route({ channel: "imessage" }, undefined, NOW, T, true)).toEqual({
      requested: "rcs",
      steps: [{ kind: "text" }],
    });
  });
});

describe("handleSend with the line", () => {
  let store: MemoryStore;
  let lines: string[];
  let now: number;
  let lineCalls: number;
  let telnyx: string[];

  const sender = (): Sender => {
    const ok = (channel: "sms" | "rcs"): Promise<SendOutcome> =>
      Promise.resolve({
        ok: true,
        providerMessageId: `00000000-0000-4000-8000-0000000c000${String(telnyx.length)}`,
        channel,
      });
    return {
      sms: () => {
        telnyx.push("sms");
        return ok("sms");
      },
      rcs: () => {
        telnyx.push("rcs");
        return ok("rcs");
      },
      whatsapp: () => Promise.reject(new Error("not used")),
      whatsappTemplate: () => Promise.reject(new Error("not used")),
    };
  };
  let lineIds: string[] = [];
  const line = (answers: SendOutcome[]): LineSender => ({
    imessage: (_message, id) => {
      lineCalls += 1;
      lineIds.push(id);
      return Promise.resolve(
        answers.shift() ?? { ok: true, providerMessageId: "msg_out0002", channel: "imessage" },
      );
    },
  });
  const deps = (lineSender: LineSender | undefined): SendDeps => {
    const captured = capturedLogger();
    lines = captured.lines;
    return {
      store,
      now: () => now,
      log: captured.logger,
      optOutKey: FAKE_OPT_OUT_HASH_KEY,
      sender: sender(),
      templates: {},
      ownNumbers: [OUR_NUMBER],
      ...(lineSender === undefined ? {} : { line: lineSender }),
    };
  };
  let n = 0;
  const sendEvent = (data: Record<string, unknown> = {}) => {
    n += 1;
    return buildEnvelope(
      messagingGatewayEvents["message.send"],
      {
        data: {
          toE164: NUMBER,
          text: "Your order is ready.",
          priority: "normal",
          ...data,
        } as never,
        correlationId: "00000000-0000-7000-8000-000000000001",
        idempotencyKey: `line-key-${String(n).padStart(4, "0")}`,
        actor: { kind: "system" },
      },
      () => now,
    );
  };
  const wrote = (channel: "sms" | "imessage") =>
    store.tx((tx) => tx.touchContact(NUMBER, channel, new Date(now)));
  const failed = () =>
    store.events.filter((e) => e.type === "message.failed").map((e) => e.data["error"]);
  const checkContracts = () => {
    for (const e of store.events) {
      const def = (messagingGatewayEvents as Record<string, EventDef | undefined>)[e.type];
      expect(def && parseEvent(def, e).ok, e.type).toBe(true);
    }
  };

  beforeEach(() => {
    store = memoryStore();
    now = NOW;
    lineCalls = 0;
    lineIds = [];
    telnyx = [];
  });

  it("a reply to a number that wrote on the line goes on the line, recorded as such", async () => {
    await wrote("imessage");
    expect(await handleSend(deps(line([])), sendEvent(), 1)).toBe("ack");
    expect(lineCalls).toBe(1);
    expect(telnyx).toEqual([]);
    expect(store.outbound[0]).toMatchObject({
      status: "sent",
      channelRequested: "imessage",
      channelDelivered: "imessage",
      providerMessageId: "msg_out0002",
    });
    checkContracts();
  });

  it("any refusal from Blooio falls back to Telnyx at once, never dropped", async () => {
    await wrote("imessage");
    const refused = line([{ ok: false, code: "conversation_streak_limit", transient: false }]);
    expect(await handleSend(deps(refused), sendEvent(), 1)).toBe("ack");
    expect(lineCalls).toBe(1);
    expect(telnyx).toEqual(["rcs"]);
    expect(store.outbound[0]).toMatchObject({ status: "sent", channelDelivered: "rcs" });
    expect(lines.join("\n")).toContain("send_fallback");
    expect(failed()).toEqual([]);
  });

  it("Blooio not answering is retried once on the line with the same key, then falls back", async () => {
    await wrote("imessage");
    const down = line([
      { ok: false, code: "network", transient: true },
      { ok: false, code: "network", transient: true },
    ]);
    const d = deps(down);
    const event = sendEvent();
    expect(await handleSend(d, event, 1)).toBe("retry");
    expect(telnyx).toEqual([]);
    expect(await handleSend(d, event, 2)).toBe("ack");
    expect(lineCalls).toBe(2);
    expect(lineIds[0]).toBe(lineIds[1]);
    expect(lineIds[0]).toBe(event.id);
    expect(telnyx).toEqual(["rcs"]);
    expect(store.outbound[0]).toMatchObject({ status: "sent", channelDelivered: "rcs" });
  });

  it("Blooio's opt-out refusal records the opt-out and sends nothing by Telnyx (D-162 reading 4)", async () => {
    await wrote("imessage");
    const stopped = line([
      { ok: false, code: "recipient_opted_out", transient: false, stop: true },
    ]);
    expect(await handleSend(deps(stopped), sendEvent(), 1)).toBe("ack");
    expect(telnyx).toEqual([]);
    expect(failed()).toEqual(["opted_out"]);
    expect(store.optOuts.size).toBe(1);
    const optedOut = store.events.filter((e) => e.type === "messaging.opted_out");
    expect(optedOut.map((e) => e.data["keyword"])).toEqual(["blooio_opted_out"]);
    checkContracts();
  });

  it("a vendor message never goes on the line: vendors are not on iMessage (D-162 item 3)", async () => {
    await wrote("imessage");
    expect(
      await handleSend(deps(line([])), sendEvent({ templateKey: "vendor.new_order" }), 1),
    ).toBe("ack");
    expect(lineCalls).toBe(0);
    expect(telnyx).toEqual(["rcs"]);
  });

  it("with the flag off (no line), the same number gets Telnyx", async () => {
    await wrote("imessage");
    expect(await handleSend(deps(undefined), sendEvent(), 1)).toBe("ack");
    expect(telnyx).toEqual(["rcs"]);
    expect(store.outbound[0]).toMatchObject({ channelRequested: "rcs" });
  });

  it("asking for imessage for a number that last wrote by SMS goes by SMS, never the line", async () => {
    await wrote("sms");
    expect(await handleSend(deps(line([])), sendEvent({ channel: "imessage" }), 1)).toBe("ack");
    expect(lineCalls).toBe(0);
    expect(telnyx).toEqual(["sms"]);
  });

  it("a number opted out on our record gets nothing on the line, whatever the priority", async () => {
    await wrote("imessage");
    const hash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER);
    await store.tx((tx) => tx.optOut(hash, "STOP", new Date(now)));
    for (const priority of ["high", "normal", "low"]) {
      expect(await handleSend(deps(line([])), sendEvent({ priority }), 1)).toBe("ack");
    }
    expect(lineCalls).toBe(0);
    expect(telnyx).toEqual([]);
    expect(failed()).toEqual(["opted_out", "opted_out", "opted_out"]);
    checkContracts();
  });
});
