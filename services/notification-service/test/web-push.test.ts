import { describe, expect, it } from "vitest";

import { base64Url } from "../src/lib/bytes";
import { buildPushRequest, encryptPayload, fromBase64Url, MAX_PLAINTEXT } from "../src/web-push";

/**
 * Web Push (RFC 8030) with message encryption (RFC 8291, aes128gcm) and VAPID (RFC 8292), on Web
 * Crypto only. The encryption is checked byte for byte against RFC 8291's own example (section 5
 * and Appendix A); the VAPID token against the public key with Web Crypto's verifier. Sending to a
 * real push service is not tested here: every push service needs a subscription a real browser
 * made (see the skipped test below).
 */

// RFC 8291's published example values (section 5, Appendix A): public test data, not secrets.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg", // gitleaks:allow (RFC 8291's example auth secret)
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

/** A made-up VAPID key pair for these tests only (never a real one). */
async function vapidKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  // The owner's form (docs/ENV.md): the private key as PKCS#8, base64url.
  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return {
    publicKey: base64Url(raw),
    privateKey: base64Url(pkcs8),
    verifyKey: pair.publicKey,
  };
}

const subscription = {
  endpoint: "https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV",
  keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret },
};

describe("message encryption (RFC 8291)", () => {
  it("gives RFC 8291's example body exactly, from its keys and salt", async () => {
    const body = await encryptPayload(new TextEncoder().encode(RFC.plaintext), subscription.keys, {
      sender: { publicKey: RFC.asPublic, privateKey: RFC.asPrivate },
      salt: fromBase64Url(RFC.salt),
    });
    expect(base64Url(body)).toBe(RFC.body);
  });

  it("a fresh sender key and salt each time: two encryptions of one message differ", async () => {
    const text = new TextEncoder().encode("New order D4821");
    const a = await encryptPayload(text, subscription.keys);
    const b = await encryptPayload(text, subscription.keys);
    expect(base64Url(a)).not.toBe(base64Url(b));
    // salt 16 + record size 4 + key id length 1 + key 65, then the text, its delimiter and the tag.
    expect(a.byteLength).toBe(86 + text.byteLength + 1 + 16);
  });

  it("refuses a subscription key that is not an uncompressed P-256 point or an auth secret that is not 16 bytes", async () => {
    const text = new TextEncoder().encode("x");
    await expect(
      encryptPayload(text, { p256dh: base64Url(new Uint8Array(33)), auth: RFC.authSecret }),
    ).rejects.toThrow();
    await expect(
      encryptPayload(text, { p256dh: RFC.uaPublic, auth: base64Url(new Uint8Array(8)) }),
    ).rejects.toThrow();
  });

  it("keeps the body within the 4096 octets every push service accepts: 3993 octets of text, no more", async () => {
    expect(MAX_PLAINTEXT).toBe(3993);
    const body = await encryptPayload(new Uint8Array(MAX_PLAINTEXT), subscription.keys);
    expect(body.byteLength).toBe(4096);
    await expect(
      encryptPayload(new Uint8Array(MAX_PLAINTEXT + 1), subscription.keys),
    ).rejects.toThrow();
  });
});

describe("the push request (RFC 8030, RFC 8292)", () => {
  it("POSTs the encrypted body with TTL, urgency and a VAPID token for the endpoint's origin", async () => {
    const keys = await vapidKeys();
    const now = Date.parse("2026-12-04T12:00:00.000Z");
    const request = await buildPushRequest(
      subscription,
      { title: "New order D4821", url: "https://vendors.heydovo.com/orders" },
      {
        vapid: { ...keys, subject: "mailto:ops@heydovo.com" },
        ttlSeconds: 300,
        urgency: "high",
        now,
      },
    );
    expect(request.method).toBe("POST");
    expect(request.url).toBe(subscription.endpoint);
    expect(request.headers.get("content-encoding")).toBe("aes128gcm");
    expect(request.headers.get("content-type")).toBe("application/octet-stream");
    expect(request.headers.get("ttl")).toBe("300");
    expect(request.headers.get("urgency")).toBe("high");

    const auth = request.headers.get("authorization") ?? "";
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(auth);
    expect(match).not.toBeNull();
    const [h = "", p = "", s = "", k = ""] = match?.slice(1) ?? [];
    expect(k).toBe(keys.publicKey);
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(h)))).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(p)))).toEqual({
      aud: "https://push.example.net",
      exp: now / 1000 + 12 * 3600,
      sub: "mailto:ops@heydovo.com",
    });
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      keys.verifyKey,
      fromBase64Url(s),
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(valid).toBe(true);
    const body = new Uint8Array(await request.arrayBuffer());
    expect(body.byteLength).toBeGreaterThan(86 + 16);
  });

  it("refuses an endpoint that is not https", async () => {
    const keys = await vapidKeys();
    await expect(
      buildPushRequest(
        { ...subscription, endpoint: "http://push.example.net/x" },
        { title: "x" },
        { vapid: { ...keys, subject: "mailto:ops@heydovo.com" } },
      ),
    ).rejects.toThrow();
  });

  it.skip("delivers to a real push service (not run: every push service needs a subscription made by a real browser, and none exists without a third-party account; the owner's staging check)", () => {
    // Intentionally empty: see the reason above.
  });
});

describe("the VAPID key pair", () => {
  it("refuses a private key that is not the public key's", async () => {
    const a = await vapidKeys();
    const b = await vapidKeys();
    await expect(
      buildPushRequest(
        subscription,
        { kind: "new_order" },
        {
          vapid: {
            publicKey: a.publicKey,
            privateKey: b.privateKey,
            subject: "mailto:ops@heydovo.com",
          },
        },
      ),
    ).rejects.toThrow(/not the public key/);
  });
});
