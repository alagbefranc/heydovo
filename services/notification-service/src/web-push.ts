import { base64Url } from "./lib/bytes";

/**
 * Web Push for the vendor and admin portals (RFC 8030), on Web Crypto alone (no library): the
 * payload encrypted for the browser's subscription (RFC 8291, aes128gcm, one record) and the request
 * signed with our VAPID key (RFC 8292). This module only builds the request; nothing here stores a
 * subscription or decides who gets a push. The VAPID keys are the owner's (docs/ENV.md); a push
 * never carries a code, a link token or a customer's details.
 */

export interface PushKeys {
  /** The browser's P-256 public key, uncompressed (65 bytes), base64url. */
  p256dh: string;
  /** The browser's 16-byte auth secret, base64url. */
  auth: string;
}

export interface PushSubscription {
  endpoint: string;
  keys: PushKeys;
}

export interface Vapid {
  /** Our P-256 public key, uncompressed (65 bytes), base64url: the browser subscribed with it. */
  publicKey: string;
  /** Its private key as PKCS#8, base64url (the owner's form, docs/ENV.md). */
  privateKey: string;
  /** Who the push service may contact: `mailto:` or `https:`. */
  subject: string;
}

const RECORD_SIZE = 4096;
/**
 * A push service need accept only 4096 octets of body (RFC 8291 §4): the 86-octet header, the
 * delimiter and the 16-octet tag leave 3993 octets of plaintext.
 */
export const MAX_PLAINTEXT = 4096 - 86 - 17;
const encoder = new TextEncoder();

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
};

async function hmac(key: Uint8Array, data: Uint8Array) {
  const k = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new Uint8Array(data)));
}

/** A P-256 point as a JWK (uncompressed: 0x04 || x || y), with `d` when it is a private key. */
function pointJwk(publicKey: Uint8Array, d?: string): JsonWebKey {
  if (publicKey.byteLength !== 65 || publicKey[0] !== 4) {
    throw new Error("not an uncompressed P-256 point");
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: base64Url(publicKey.slice(1, 33)),
    y: base64Url(publicKey.slice(33)),
    ...(d === undefined ? {} : { d }),
  };
}

/**
 * The aes128gcm body for one subscription (RFC 8291 §3.4): ECDH with a fresh sender key, the
 * browser's auth secret, a fresh salt. `fixed` is for RFC 8291's own example only.
 */
export async function encryptPayload(
  plaintext: Uint8Array,
  keys: PushKeys,
  fixed?: { sender: { publicKey: string; privateKey: string }; salt: Uint8Array<ArrayBuffer> },
): Promise<Uint8Array<ArrayBuffer>> {
  if (plaintext.byteLength > MAX_PLAINTEXT) throw new Error("push payload too large");
  const uaPublic = fromBase64Url(keys.p256dh);
  const authSecret = fromBase64Url(keys.auth);
  if (authSecret.byteLength !== 16) throw new Error("auth secret must be 16 bytes");
  const receiver = await crypto.subtle.importKey(
    "jwk",
    pointJwk(uaPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  let senderPrivate: CryptoKey;
  let asPublic: Uint8Array<ArrayBuffer>;
  if (fixed === undefined) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    senderPrivate = pair.privateKey;
    asPublic = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
  } else {
    asPublic = fromBase64Url(fixed.sender.publicKey);
    senderPrivate = await crypto.subtle.importKey(
      "jwk",
      pointJwk(asPublic, fixed.sender.privateKey),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
  }
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));

  const ecdhSecret = new Uint8Array(
    // Web Crypto's member is `public` (workers-types spells it `$public`).
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: receiver } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      senderPrivate,
      256,
    ),
  );
  const prkKey = await hmac(authSecret, ecdhSecret);
  const keyInfo = concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hmac(prkKey, concat(keyInfo, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, encoder.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
  const nonce = (await hmac(prk, encoder.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);

  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // The last (and only) record ends with the delimiter 0x02 and no padding.
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aes,
      concat(plaintext, new Uint8Array([2])),
    ),
  );
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.byteLength;
  return concat(header, asPublic, ciphertext);
}

/**
 * The VAPID private key, checked to be the one `publicKey` names (a browser subscribed with the
 * public key: a token signed by another key is refused by the push service).
 */
async function vapidSigningKey(vapid: Vapid): Promise<CryptoKey> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    fromBase64Url(vapid.privateKey),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  const expected = pointJwk(fromBase64Url(vapid.publicKey));
  if (jwk.x !== expected.x || jwk.y !== expected.y) {
    throw new Error("the VAPID private key is not the public key's");
  }
  return key;
}

/** The VAPID token (RFC 8292 §2): ES256 over the endpoint's origin, valid 12 hours. */
async function vapidToken(endpoint: URL, vapid: Vapid, now: number): Promise<string> {
  if (!/^(mailto:|https:)/.test(vapid.subject))
    throw new Error("VAPID subject must be mailto: or https:");
  const key = await vapidSigningKey(vapid);
  const part = (value: object) => base64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: endpoint.origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: vapid.subject,
  })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(unsigned),
  );
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

/**
 * The push service request for one subscription. A 201 means taken; 404 or 410 means the
 * subscription is gone (forget it); 413 is a payload too large (never retry it); anything else is
 * a failure to retry later.
 */
export async function buildPushRequest(
  subscription: PushSubscription,
  message: Record<string, string>,
  options: {
    vapid: Vapid;
    ttlSeconds?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    now?: number;
  },
): Promise<Request> {
  const endpoint = new URL(subscription.endpoint);
  if (endpoint.protocol !== "https:") throw new Error("push endpoint must be https");
  const body = await encryptPayload(encoder.encode(JSON.stringify(message)), subscription.keys);
  const token = await vapidToken(endpoint, options.vapid, options.now ?? Date.now());
  return new Request(endpoint, {
    method: "POST",
    headers: {
      authorization: `vapid t=${token}, k=${options.vapid.publicKey}`,
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(options.ttlSeconds ?? 3600),
      urgency: options.urgency ?? "normal",
    },
    body,
  });
}

/** Sends one push: `gone` (404, 410) means forget the subscription; never throws. */
export function webPushSender(
  vapid: Vapid,
  fetcher: (request: Request) => Promise<Response>,
): {
  send(
    subscription: { endpoint: string; p256dh: string; auth: string },
    message: Record<string, string>,
  ): Promise<"sent" | "gone" | "failed">;
} {
  return {
    async send(subscription, message) {
      try {
        const request = await buildPushRequest(
          { endpoint: subscription.endpoint, keys: subscription },
          message,
          { vapid, ttlSeconds: 600, urgency: "high" },
        );
        const response = await fetcher(request);
        await response.body?.cancel();
        if (response.status === 404 || response.status === 410) return "gone";
        return response.status >= 200 && response.status < 300 ? "sent" : "failed";
      } catch {
        return "failed";
      }
    },
  };
}
