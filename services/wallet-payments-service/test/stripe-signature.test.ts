import { describe, expect, it } from "vitest";

import { verifyStripeSignature } from "../src/stripe-signature";
import { FAKE_CONNECT_WEBHOOK_SECRET, FAKE_WEBHOOK_SECRET } from "./fake-keys";
import { sign } from "./sign";

const NOW = 1_796_000_000_000;
const body = JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded" });
const nowS = Math.floor(NOW / 1000);
const verify = (header: string | null, raw = body, secrets = [FAKE_WEBHOOK_SECRET]) =>
  verifyStripeSignature({ header, raw: new TextEncoder().encode(raw), secrets, now: NOW });

describe("Stripe-Signature (docs/SECURITY.md rule 7)", () => {
  it("accepts a fresh, correct signature with either endpoint's secret", async () => {
    expect(await verify(await sign(body, nowS))).toBe(true);
    expect(
      await verify(await sign(body, nowS, FAKE_CONNECT_WEBHOOK_SECRET), body, [
        FAKE_WEBHOOK_SECRET,
        FAKE_CONNECT_WEBHOOK_SECRET,
      ]),
    ).toBe(true);
  });

  it("accepts any one matching v1 among several (Stripe signs with each live secret)", async () => {
    const good = await sign(body, nowS);
    const header = `t=${String(nowS)},v1=${"0".repeat(64)},${good.split(",")[1] ?? ""},v0=abc`;
    expect(await verify(header)).toBe(true);
  });

  it("refuses a forgery, a changed body, another secret, an old or future timestamp, and junk", async () => {
    expect(await verify(null)).toBe(false);
    expect(await verify("")).toBe(false);
    expect(await verify("t=abc,v1=00")).toBe(false);
    expect(await verify(`t=${String(nowS)},v1=${"a".repeat(64)}`)).toBe(false);
    expect(await verify(await sign(body, nowS), `${body} `)).toBe(false);
    expect(await verify(await sign(body, nowS, "whsec_other"))).toBe(false);
    expect(await verify(await sign(body, nowS - 301))).toBe(false);
    expect(await verify(await sign(body, nowS + 301))).toBe(false);
    expect(await verify(await sign(body, nowS - 299))).toBe(true);
    // Only v1 counts: a v0 (test-mode legacy) signature alone is refused.
    const v1 = (await sign(body, nowS)).split("v1=")[1] ?? "";
    expect(await verify(`t=${String(nowS)},v0=${v1}`)).toBe(false);
    expect(await verify(await sign(body, nowS), body, [])).toBe(false);
  });
});
