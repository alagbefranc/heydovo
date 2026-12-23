import { hex } from "./lib/bytes";

/**
 * Pseudonyms (docs/ENV.md PSEUDONYM_KEY; docs/THREAT_MODEL.md, "Analytics re-identification"):
 * HMAC-SHA256 over `<kind>:<id>`, as 64 lowercase hex. Keyed, because a plain hash of an id can be
 * recomputed by anyone who has the id; with its kind, so one id never gives the same pseudonym in
 * two roles. Order and refund ids are treated like user and vendor ids: order-booking and the wallet
 * keep them beside the person, so a raw one here would lead straight back.
 *
 * Every version held answers, the newest first. A link is stored under every one of them, and one
 * found under some is stored under the others too (src/db.ts `subject`), so Workers with and
 * without a new key, or a rollback, never split a person or an order in two.
 */

export type Kind = "user" | "vendor" | "order" | "refund";

export interface Pseudonym {
  keyVersion: number;
  hash: string;
}

export type Pseudonymise = (kind: Kind, id: string) => Promise<[Pseudonym, ...Pseudonym[]]>;

const encoder = new TextEncoder();

async function hmac(key: string, text: string): Promise<string> {
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(text)));
}

/** From PSEUDONYM_KEY_V1 … _V9 (src/config.ts checks their shape and that one is set). */
export function pseudonymiserFrom(config: Readonly<Record<string, unknown>>): Pseudonymise {
  const keys: { keyVersion: number; key: string }[] = [];
  for (let keyVersion = 9; keyVersion >= 1; keyVersion -= 1) {
    const key = config[`PSEUDONYM_KEY_V${String(keyVersion)}`];
    if (typeof key === "string") keys.push({ keyVersion, key });
  }
  return async (kind, id) => {
    const text = `${kind}:${id.toLowerCase()}`;
    const [newest, ...older] = await Promise.all(
      keys.map(async ({ keyVersion, key }) => ({ keyVersion, hash: await hmac(key, text) })),
    );
    if (newest === undefined) throw new Error("no pseudonym key");
    return [newest, ...older];
  };
}
