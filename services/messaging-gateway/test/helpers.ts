import type { Envelope } from "@heydovo/contracts";

import { createLogger } from "../src/lib/logger";
import type { Logger } from "../src/lib/logger";
import type { InboundRow, Store, Tx } from "../src/store";
import { FAKE_SIGNING_SEED_HEX } from "./fake-keys";

/** Fake numbers in the reserved 555-01xx range. */
export const NUMBER = "+12045550123";
export const OUR_NUMBER = "+12045550100";
export const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

const hexBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

const PKCS8_ED25519 = "302e020100300506032b657004220420";

/** The private half of test/fake-keys.ts's public key (or another seed: a forger's key). */
export function signingKey(seedHex = FAKE_SIGNING_SEED_HEX): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    hexBytes(PKCS8_ED25519 + seedHex),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** A webhook request signed as Telnyx signs (Ed25519 over `timestamp|rawBody`). */
export async function signedRequest(
  body: string,
  options: { timestamp?: number; seedHex?: string; sendBody?: string } = {},
): Promise<Request> {
  const timestamp = String(options.timestamp ?? Math.floor(NOW / 1000));
  const key = await signingKey(options.seedHex);
  const signature = await crypto.subtle.sign(
    "Ed25519",
    key,
    new TextEncoder().encode(`${timestamp}|${body}`),
  );
  return new Request("https://gateway.test/webhooks/messaging", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "telnyx-signature-ed25519": b64(signature),
      "telnyx-timestamp": timestamp,
    },
    body: options.sendBody ?? body,
  });
}

let counter = 0;
/** A unique Telnyx-style id (uuid shape). */
export function telnyxId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, "0")}`;
}

/** A Telnyx `message.received` webhook (fields per the telnyx-messaging skill's reference). */
export function inbound(
  payload: Record<string, unknown> = {},
  data: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    data: {
      record_type: "event",
      id: telnyxId(),
      event_type: "message.received",
      occurred_at: new Date(NOW).toISOString(),
      payload: {
        record_type: "message",
        id: telnyxId(),
        direction: "inbound",
        type: "SMS",
        from: { phone_number: NUMBER, carrier: "Fake", line_type: "Wireless" },
        to: [{ phone_number: OUR_NUMBER }],
        text: "hello",
        media: [],
        ...payload,
      },
      ...data,
    },
    meta: { attempt: 1, delivered_to: "https://gateway.test/webhooks/messaging" },
  });
}

export interface MemoryStore extends Store {
  inbound: InboundRow[];
  optOuts: Map<string, { keyword: string; at: Date }>;
  events: Envelope[];
  /** Makes the next transaction fail with this SQLSTATE (08006: an outage; 23514: a check). */
  failNext: string | false;
}

/** The in-memory store: a transaction applies all of its writes or none. */
export function memoryStore(): MemoryStore {
  const store: MemoryStore = {
    inbound: [],
    optOuts: new Map(),
    events: [],
    failNext: false,
    async tx(work) {
      const failure = store.failNext;
      if (failure !== false) {
        store.failNext = false;
        throw Object.assign(new Error("database error"), { code: failure });
      }
      const inbound = [...store.inbound];
      const optOuts = new Map(store.optOuts);
      const events = [...store.events];
      const tx: Tx = {
        insertInbound(row) {
          if (inbound.some((r) => r.providerMessageId === row.providerMessageId)) {
            return Promise.resolve(false);
          }
          inbound.push(row);
          return Promise.resolve(true);
        },
        optOut(phoneHash, keyword, at) {
          if (optOuts.has(phoneHash)) return Promise.resolve(false);
          optOuts.set(phoneHash, { keyword, at });
          return Promise.resolve(true);
        },
        optIn(phoneHash) {
          return Promise.resolve(optOuts.delete(phoneHash));
        },
        writeEvent(envelope) {
          events.push(envelope);
          return Promise.resolve();
        },
      };
      const result = await work(tx);
      store.inbound = inbound;
      store.optOuts = optOuts;
      store.events = events;
      return result;
    },
  };
  return store;
}

/** A logger whose lines are kept, to check that no text or number reaches a log. */
export function capturedLogger(): { lines: string[]; logger: Logger } {
  const lines: string[] = [];
  return {
    lines,
    logger: createLogger({
      service: "messaging-gateway",
      correlationId: "c",
      sink: (l) => lines.push(l),
    }),
  };
}
