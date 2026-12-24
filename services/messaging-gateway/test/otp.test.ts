import { MESSAGING_CODE_ENTRYPOINT, messagingGatewayMethods } from "@heydovo/contracts";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import worker, { AuthSecurityCodeApi, AuthSecurityLookupApi } from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { otpRpc, sendOneTimeCode } from "../src/otp";
import type { OtpDeps } from "../src/otp";
import type { Outgoing, Sender, SendOutcome } from "../src/telnyx-send";
import { phoneHash } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY } from "./fake-keys";
import { capturedLogger, memoryStore, NOW, NUMBER, OUR_NUMBER } from "./helpers";
import type { MemoryStore } from "./helpers";

/** Made-up numbers only (555-01xx); the code is a fixture, never a real one. */
const OTHER = "+12045550188";
const CODE = "482913";
const CID = uuidv7(NOW);

/** A Telnyx stand-in for the RCS/SMS path: records each call, answers from a queue. */
function fakeSender(answers: SendOutcome[] = []) {
  const calls: { kind: string; message: Outgoing }[] = [];
  const answer = (): SendOutcome =>
    answers.shift() ?? {
      ok: true,
      providerMessageId: `00000000-0000-4000-8000-0000000b${String(calls.length).padStart(4, "0")}`,
      channel: "sms",
    };
  const record = (kind: string) => (message: Outgoing) => {
    calls.push({ kind, message });
    return Promise.resolve(answer());
  };
  const sender: Sender = {
    sms: record("sms"),
    rcs: record("rcs"),
    whatsapp: record("whatsapp"),
    whatsappTemplate: () => Promise.reject(new Error("never a template")),
  };
  return { sender, calls };
}

let store: MemoryStore;
let fake: ReturnType<typeof fakeSender>;
let lines: string[];

function deps(): OtpDeps {
  const captured = capturedLogger();
  lines = captured.lines;
  return {
    store,
    sender: fake.sender,
    optOutKey: FAKE_OPT_OUT_HASH_KEY,
    now: () => NOW,
    log: captured.logger,
    ownNumbers: [OUR_NUMBER],
  };
}

const input = (over: Record<string, unknown> = {}) =>
  ({
    phoneE164: NUMBER,
    code: CODE,
    purpose: "setup",
    locale: "en",
    idempotencyKey: "start-otp-attempt-1",
    ...over,
  }) as Parameters<typeof sendOneTimeCode>[1];

beforeEach(() => {
  store = memoryStore();
  fake = fakeSender();
});

describe("sendOneTimeCode", () => {
  it("texts the fixed English text on the RCS/SMS path, stores it with the code masked, logs neither", async () => {
    const out = await sendOneTimeCode(deps(), input(), CID);
    expect(out).toEqual({ status: "sent" });
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call?.kind).toBe("rcs");
    expect(call?.message).toEqual({
      to: NUMBER,
      text: `Dovo: your Hey Dovo code is ${CODE}. Enter it only on the Hey Dovo page you have open. Never share it, not even with Dovo in chat.`,
    });
    const row = store.outbound[0];
    expect(row).toMatchObject({ toE164: NUMBER, priority: "high", status: "sent" });
    expect(row?.textRedacted).not.toContain(CODE);
    expect(row?.textRedacted).toContain("[REDACTED]");
    expect(row?.idempotencyKey).toMatch(/^otp:[0-9a-f]{64}$/);
    // Nothing goes to an event: no message.send, no outbox row carrying the code.
    expect(store.events).toEqual([]);
    const logged = lines.join("\n");
    expect(logged).toContain("otp_send");
    expect(logged).not.toMatch(new RegExp(`${CODE}|5550123|start-otp-attempt`));
  });

  it("texts the fixed French text, stored without the code", async () => {
    await sendOneTimeCode(deps(), input({ locale: "fr", purpose: "vendor_staff_phone" }), CID);
    expect(store.outbound[0]?.textRedacted).toBe(
      "Dovo : votre code Hey Dovo est [REDACTED]. Saisissez-le uniquement sur la page Hey Dovo que vous avez ouverte. Ne le partagez jamais, pas même avec Dovo dans la conversation.",
    );
    expect(fake.calls[0]?.message.text).toBe(
      `Dovo : votre code Hey Dovo est ${CODE}. Saisissez-le uniquement sur la page Hey Dovo que vous avez ouverte. Ne le partagez jamais, pas même avec Dovo dans la conversation.`,
    );
  });

  it("sends once per key and number: a repeat answers sent and sends nothing", async () => {
    await sendOneTimeCode(deps(), input(), CID);
    expect(await sendOneTimeCode(deps(), input({ code: "111111" }), CID)).toEqual({
      status: "sent",
    });
    expect(fake.calls).toHaveLength(1);
    // The key is scoped to the number, as auth-security's own key is.
    await sendOneTimeCode(deps(), input({ phoneE164: OTHER }), CID);
    expect(fake.calls).toHaveLength(2);
  });

  it("Telnyx not taking it (429/503): refused provider_unavailable, and the same key may try again", async () => {
    fake = fakeSender([{ ok: false, code: "10011", transient: true }]);
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "provider_unavailable",
    });
    expect(store.outbound[0]).toMatchObject({ status: "sending", claimToken: undefined });
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({ status: "sent" });
    expect(fake.calls).toHaveLength(2);
    expect(store.outbound).toHaveLength(1);
  });

  it("a release that fails after a 429 is logged, and the held key is never sent twice", async () => {
    fake = fakeSender([{ ok: false, code: "10011", transient: true }]);
    const d = deps();
    let n = 0;
    const tx = store.tx.bind(store);
    d.store = {
      ...store,
      tx: (work) => {
        n += 1;
        if (n === 2) return Promise.reject(Object.assign(new Error("db"), { code: "08006" }));
        return tx(work);
      },
    };
    expect(await sendOneTimeCode(d, input(), CID)).toEqual({
      status: "refused",
      reason: "provider_unavailable",
    });
    expect(lines.join("\n")).toContain("otp_release_failed");
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "in_flight",
    });
    expect(fake.calls).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(new RegExp(`${CODE}|5550123`));
  });

  it("no answer from Telnyx: refused send_unknown, recorded unknown, never sent again under the key", async () => {
    fake = fakeSender([
      { ok: false, code: "provider_unreachable", transient: false, ambiguous: true },
    ]);
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "send_unknown",
    });
    expect(store.outbound[0]).toMatchObject({ status: "unknown", error: "send_unknown" });
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "send_unknown",
    });
    expect(fake.calls).toHaveLength(1);
  });

  it("Telnyx's STOP refusal: refused opted_out, the opt-out recorded and published once", async () => {
    fake = fakeSender([{ ok: false, code: "40300", transient: false, stop: true }]);
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "opted_out",
    });
    expect(store.optOuts.get(await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER))?.keyword).toBe(
      "40300",
    );
    expect(store.events.map((e) => e.type)).toEqual(["messaging.opted_out"]);
    expect(store.outbound[0]).toMatchObject({ status: "failed", error: "opted_out" });
    // A repeat of an unsent key sends nothing.
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "not_sent",
    });
    expect(fake.calls).toHaveLength(1);
  });

  it("any other refusal: refused provider_refused, recorded failed with Telnyx's code only", async () => {
    fake = fakeSender([{ ok: false, code: "40310", transient: false }]);
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "provider_refused",
    });
    expect(store.outbound[0]).toMatchObject({ status: "failed", error: "telnyx_40310" });
    expect(store.events).toEqual([]);
  });

  it("a key another call is sending: refused in_flight, nothing sent", async () => {
    let release: (value: SendOutcome) => void = () => undefined;
    const first = fakeSender();
    first.sender.rcs = (message) => {
      first.calls.push({ kind: "rcs", message });
      return new Promise((resolve) => (release = resolve));
    };
    fake = first;
    const pending = sendOneTimeCode(deps(), input(), CID);
    await vi.waitFor(() => {
      expect(first.calls).toHaveLength(1);
    });
    expect(await sendOneTimeCode(deps(), input(), CID)).toEqual({
      status: "refused",
      reason: "in_flight",
    });
    release({
      ok: true,
      providerMessageId: "00000000-0000-4000-8000-0000000c0001",
      channel: "rcs",
    });
    expect(await pending).toEqual({ status: "sent" });
    expect(first.calls).toHaveLength(1);
  });

  it("Telnyx took it but the record failed: still sent (the code is on its way), logged", async () => {
    const d = deps();
    let n = 0;
    const tx = store.tx.bind(store);
    d.store = {
      ...store,
      tx: (work) => {
        n += 1;
        if (n === 2) return Promise.reject(Object.assign(new Error("db"), { code: "08006" }));
        return tx(work);
      },
    };
    expect(await sendOneTimeCode(d, input(), CID)).toEqual({ status: "sent" });
    expect(lines.join("\n")).toContain("otp_record_failed");
  });
});

describe("otpRpc", () => {
  const meta = () => ({ correlationId: uuidv7() });

  it("refuses a malformed input or meta with VALIDATION_FAILED, sending nothing", async () => {
    for (const [i, m] of [
      [input({ code: "12345" }), meta()],
      [input({ text: "free text" }), meta()],
      [input({ phoneE164: "2045550123" }), meta()],
      [input(), {}],
    ]) {
      await expect(otpRpc(i, m, () => deps())).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    expect(fake.calls).toEqual([]);
  });

  it("answers UNAVAILABLE without config, or when the database fails before the send", async () => {
    await expect(otpRpc(input(), meta(), () => undefined)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    store.failNext = "08006";
    await expect(otpRpc(input(), meta(), () => deps())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(fake.calls).toEqual([]);
    expect(lines.join("\n")).not.toMatch(new RegExp(`${CODE}|5550123`));
  });

  it("returns what the contract allows", async () => {
    const out = await otpRpc(input(), meta(), () => deps());
    expect(messagingGatewayMethods.sendOneTimeCode.output.safeParse(out).success).toBe(true);
  });
});

describe("the AuthSecurityCodeApi entrypoint", () => {
  type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;

  it("is the contract's entrypoint, for auth-security alone, exposing only sendOneTimeCode", () => {
    expect(MESSAGING_CODE_ENTRYPOINT).toBe("AuthSecurityCodeApi");
    expect(messagingGatewayMethods.sendOneTimeCode.callers).toEqual(["auth-security-service"]);
    const own = Object.getOwnPropertyNames(AuthSecurityCodeApi.prototype).filter(
      (k) => k !== "constructor",
    );
    expect(own).toEqual(["sendOneTimeCode"]);
    expect(Object.getOwnPropertyNames(AuthSecurityLookupApi.prototype)).not.toContain(
      "sendOneTimeCode",
    );
    expect("sendOneTimeCode" in worker).toBe(false);
  });

  it("refuses a malformed call with VALIDATION_FAILED over RPC, logging no code", async () => {
    const fn = (exports as unknown as Record<string, Stub | undefined>)["AuthSecurityCodeApi"]?.[
      "sendOneTimeCode"
    ];
    if (fn === undefined) throw new Error("no stub for AuthSecurityCodeApi");
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    const call = async () => await fn({ ...input(), purpose: "login" }, { correlationId: CID });
    await expect(call()).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(logged.join("\n")).not.toMatch(new RegExp(`${CODE}|5550123`));
    vi.restoreAllMocks();
  });
});
