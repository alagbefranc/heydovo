import { describe, expect, it } from "vitest";

import { uberSignatureVerifier } from "../src/signature";

/**
 * Uber Direct's webhook signature: `x-uber-signature` is the lowercase hex HMAC-SHA256 of the
 * raw body with the webhook signing key (Uber's docs, read 2026-12-04). The key here is made up
 * for the test; the expected signature is computed independently with WebCrypto.
 */

const KEY = "made-up-webhook-signing-key-for-tests";
const BODY = '{"kind":"event.delivery_status","id":"evt_1"}';

async function sign(key: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(body));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const headers = (signature?: string) =>
  new Headers(signature === undefined ? {} : { "x-uber-signature": signature });

describe("uberSignatureVerifier", () => {
  it("accepts the lowercase hex HMAC-SHA256 of the raw body, and nothing else", async () => {
    const verify = uberSignatureVerifier(KEY);
    const good = await sign(KEY, BODY);
    expect(await verify(BODY, headers(good))).toBe(true);
    // Lowercase hex only, as Uber's docs give it.
    expect(await verify(BODY, headers(good.toUpperCase()))).toBe(false);
    expect(await verify(`${BODY} `, headers(good))).toBe(false);
    expect(await verify(BODY, headers(await sign("another-key-entirely", BODY)))).toBe(false);
    expect(await verify(BODY, headers())).toBe(false);
    for (const bad of ["", "zz", good.slice(2), `${good}00`, `sha256=${good}`]) {
      expect(await verify(BODY, headers(bad))).toBe(false);
    }
  });
});
