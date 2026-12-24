import { env } from "cloudflare:workers";
import { messagingGatewayEvents } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { importBlooioSecret } from "../src/blooio-verify";
import { Config } from "../src/config";
import worker from "../src/index";
import { checkEnv } from "../src/lib/env";
import { uuidv7 } from "../src/lib/ids";
import { sendOneTimeCode } from "../src/otp";
import { handleSend } from "../src/outbound";
import type { Sender } from "../src/telnyx-send";
import { importPublicKey } from "../src/verify";
import { handleBlooioWebhook, handleWebhook } from "../src/webhook";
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
  LINE_NUMBER,
  mediaDeps,
  memoryStore,
  NOW,
  NUMBER,
  OUR_NUMBER,
  PROFILE_ID,
  signedRequest,
} from "./helpers";
import type { MemoryStore } from "./helpers";

/**
 * Dovo never talks to itself (audit H1): a message from one of its own numbers is dropped like any
 * webhook that is not a customer's, and nothing is sent to one of them.
 */
const CORRELATION = "00000000-0000-7000-8000-000000000001";
const SECRET = "whsec_fakefakefakefakefakefakefakefake0000";
const CHANNEL = "ch_test0000line";

let store: MemoryStore;
let lines: string[];
let log: ReturnType<typeof capturedLogger>["logger"];
let sent: string[];

beforeEach(() => {
  store = memoryStore();
  ({ lines, logger: log } = capturedLogger());
  sent = [];
});

const nothingKept = () => {
  expect(store.inbound).toEqual([]);
  expect(store.events).toEqual([]);
  expect(store.contacts.size).toBe(0);
  expect(store.optOuts.size).toBe(0);
};

async function telnyx(payload: Record<string, unknown>, ownNumbers: readonly string[]) {
  return handleWebhook(
    {
      store,
      now: () => NOW,
      log,
      publicKey: await importPublicKey(FAKE_TELNYX_PUBLIC_KEY),
      optOutKey: FAKE_OPT_OUT_HASH_KEY,
      profileId: PROFILE_ID,
      media: mediaDeps(),
      ownNumbers,
    },
    await signedRequest(inbound(payload)),
    CORRELATION,
  );
}

async function blooio(sender: string, ownNumbers: readonly string[]) {
  const body = JSON.stringify({
    id: "evt_test1",
    type: "message.received",
    api_version: "2026-10-01",
    data: {
      message_id: "msg_test1",
      channel_id: CHANNEL,
      channel_type: "blooio",
      direction: "inbound",
      protocol: "imessage",
      message_type: "text",
      text: "hello",
      sender,
      group: null,
      attachments: [],
    },
  });
  const seconds = String(Math.floor(NOW / 1000));
  const raw = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", raw, new TextEncoder().encode(`${seconds}.${body}`));
  const v1 = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
  return handleBlooioWebhook(
    {
      store,
      now: () => NOW,
      log,
      optOutKey: FAKE_OPT_OUT_HASH_KEY,
      enabled: true,
      key: await importBlooioSecret(SECRET),
      channelId: CHANNEL,
      ownNumbers,
    },
    new Request("https://gateway.test/webhooks/blooio", {
      method: "POST",
      headers: { "x-blooio-signature": `t=${seconds},v1=${v1}` },
      body,
    }),
    CORRELATION,
  );
}

const from = (phone_number: string, more: Record<string, unknown> = {}) => ({
  from: { phone_number },
  ...more,
});

describe("a message from one of Dovo's own numbers", () => {
  it("on Telnyx: acked, nothing stored, published or answered, whichever own number sent it", async () => {
    const own = [OUR_NUMBER, LINE_NUMBER];
    for (const number of own) {
      expect((await telnyx(from(number), own)).status).toBe(200);
    }
    nothingKept();
    expect(lines.filter((l) => l.includes('"own_number"'))).toHaveLength(2);
  });

  it("not even a STOP or a photo from it is taken", async () => {
    await telnyx(from(OUR_NUMBER, { text: "STOP" }), [OUR_NUMBER]);
    await telnyx(from(OUR_NUMBER, { media: [{ url: "https://media.telnyx.test/a.jpg" }] }), [
      OUR_NUMBER,
    ]);
    nothingKept();
  });

  it("on the Blooio line: the same", async () => {
    const own = [OUR_NUMBER, LINE_NUMBER];
    for (const number of own) expect((await blooio(number, own)).status).toBe(200);
    nothingKept();
    expect(lines.filter((l) => l.includes('"own_number"'))).toHaveLength(2);
  });

  it("anyone else is taken as before, and no log names a number", async () => {
    await telnyx({}, [OUR_NUMBER, LINE_NUMBER]);
    await telnyx(from(OUR_NUMBER), [OUR_NUMBER]);
    expect(store.inbound.map((r) => r.fromE164)).toEqual([NUMBER]);
    expect(lines.join("\n")).not.toMatch(/2045550/);
  });
});

const sender: Sender = {
  sms: (m) => take(m.to),
  rcs: (m) => take(m.to),
  whatsapp: (m) => take(m.to),
  whatsappTemplate: (to) => take(to),
};
function take(to: string) {
  sent.push(to);
  return Promise.resolve({ ok: true as const, providerMessageId: "tx-1", channel: "sms" as const });
}

const sendTo = (toE164: string, priority = "normal") =>
  buildEnvelope(
    messagingGatewayEvents["message.send"],
    {
      data: { toE164, text: "Hello", priority } as never,
      correlationId: CORRELATION,
      idempotencyKey: `own-${toE164.slice(-4)}-${priority}`,
      actor: { kind: "system" },
    },
    () => NOW,
  );

describe("a message to one of Dovo's own numbers", () => {
  const deps = () => ({
    store,
    now: () => NOW,
    log,
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    sender,
    templates: {},
    ownNumbers: [OUR_NUMBER, LINE_NUMBER],
  });

  it("is refused once, whatever its priority, and never retried", async () => {
    const events = [sendTo(OUR_NUMBER), sendTo(LINE_NUMBER, "high")];
    for (const event of events) {
      expect(await handleSend(deps(), event, 1)).toBe("ack");
      expect(await handleSend(deps(), event, 2)).toBe("ack");
    }
    expect(sent).toEqual([]);
    expect(store.outbound.map((r) => [r.status, r.error])).toEqual([
      ["refused", "invalid_message"],
      ["refused", "invalid_message"],
    ]);
    const failed = store.events.filter((e) => e.type === "message.failed");
    expect(failed.map((e) => e.data)).toEqual(
      events.map((e) => ({ messageId: e.id, error: "invalid_message" })),
    );
    for (const e of failed) {
      expect(parseEvent(messagingGatewayEvents["message.failed"], e).ok).toBe(true);
    }
    expect(lines.join("\n")).toContain('"reason":"own_number"');
    expect(lines.join("\n")).not.toMatch(/2045550/);
  });

  it("a one-time code asked for one of them is refused and not sent", async () => {
    const out = await sendOneTimeCode(
      {
        store,
        sender,
        optOutKey: FAKE_OPT_OUT_HASH_KEY,
        now: () => NOW,
        log,
        ownNumbers: [OUR_NUMBER],
      },
      {
        phoneE164: OUR_NUMBER,
        code: "482913",
        purpose: "setup",
        locale: "en",
        idempotencyKey: "start-otp-attempt-1",
      },
      uuidv7(NOW),
    );
    expect(out).toEqual({ status: "refused", reason: "provider_refused" });
    expect(sent).toEqual([]);
    expect(store.outbound).toEqual([]);
  });
});

describe("the Blooio line's own number in the config", () => {
  const good = {
    SERVICE_NAME: "messaging-gateway",
    ENVIRONMENT: "local",
    LOG_LEVEL: "info",
    TELNYX_PUBLIC_KEY: FAKE_TELNYX_PUBLIC_KEY,
    OPT_OUT_HASH_KEY: FAKE_OPT_OUT_HASH_KEY,
    TELNYX_API_KEY: FAKE_TELNYX_API_KEY,
    HEYDOVO_NUMBER_E164: FAKE_OUR_NUMBER,
    TELNYX_MESSAGING_PROFILE_ID: FAKE_PROFILE_ID,
  };
  const imessage = {
    IMESSAGE_ENABLED: "true",
    BLOOIO_LINE_API_KEY: "fake-blooio-line-key-0000000000",
    BLOOIO_WEBHOOK_SECRET: SECRET,
    BLOOIO_CHANNEL_ID: CHANNEL,
  };

  it("is optional, empty counts as unset, and a bad one is refused without its value", () => {
    expect(checkEnv(Config, good).BLOOIO_LINE_NUMBER_E164).toBeUndefined();
    expect(
      checkEnv(Config, { ...good, BLOOIO_LINE_NUMBER_E164: "" }).BLOOIO_LINE_NUMBER_E164,
    ).toBeUndefined();
    expect(
      checkEnv(Config, { ...good, BLOOIO_LINE_NUMBER_E164: LINE_NUMBER }).BLOOIO_LINE_NUMBER_E164,
    ).toBe(LINE_NUMBER);
    // Missing with the line on: the Worker still serves (only this one check is skipped).
    expect(checkEnv(Config, { ...good, ...imessage }).IMESSAGE_ENABLED).toBe("true");
    expect(() => checkEnv(Config, { ...good, BLOOIO_LINE_NUMBER_E164: "2045550190" })).toThrow(
      "Environment is not valid: BLOOIO_LINE_NUMBER_E164: invalid",
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it("missing while the line is on: said once, not on every message", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => out.push(String(line)));
    const post = async (bindings: Record<string, unknown>) =>
      worker.fetch(
        new Request("https://gateway.test/webhooks/blooio", {
          method: "POST",
          body: "{}",
        }),
        bindings as unknown as Env,
        { waitUntil: () => undefined } as unknown as ExecutionContext,
      );
    const told = () => out.filter((line) => line.includes('"own_line_number_unset"')).length;
    const on = { ...(env as unknown as Record<string, unknown>), ...imessage };
    for (let n = 0; n < 3; n += 1) expect((await post(on)).status).toBe(401);
    expect(told()).toBe(1);
    await post({ ...on, BLOOIO_LINE_NUMBER_E164: LINE_NUMBER });
    await post({ ...on, IMESSAGE_ENABLED: "false" });
    expect(told()).toBe(1);
  });
});
