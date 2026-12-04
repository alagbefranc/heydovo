import type { Envelope } from "@heydovo/contracts";

import { createLogger } from "../src/lib/logger";
import type { Logger } from "../src/lib/logger";
import type { MediaDeps } from "../src/media";
import type {
  Contact,
  InboundRow,
  OutboundRow,
  OutboundStatus,
  SendResult,
  Store,
  Tx,
} from "../src/store";
import type { Fetch } from "../src/telnyx-send";
import { FAKE_SIGNING_SEED_HEX } from "./fake-keys";

/** Fake numbers in the reserved 555-01xx range. */
export const NUMBER = "+12045550123";
export const OUR_NUMBER = "+12045550100";
/** The messaging profile the fake config names (test/fake-keys.ts). */
export const PROFILE_ID = "00000000-0000-4000-8000-0000000000aa";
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
        messaging_profile_id: PROFILE_ID,
        text: "hello",
        media: [],
        ...payload,
      },
      ...data,
    },
    meta: { attempt: 1, delivered_to: "https://gateway.test/webhooks/messaging" },
  });
}

/** An outbound row as the database holds it. */
export interface OutboundRecord extends OutboundRow, Partial<Omit<SendResult, "at">> {
  status: OutboundStatus;
  claimedAt?: Date | undefined;
  claimToken?: string | undefined;
  sentAt?: Date | undefined;
  deliveredAt?: Date | undefined;
}

export interface MemoryStore extends Store {
  inbound: InboundRow[];
  optOuts: Map<string, { keyword: string; at: Date }>;
  contacts: Map<string, Contact>;
  outbound: OutboundRecord[];
  events: Envelope[];
  /** Makes the next transaction fail with this SQLSTATE (08006: an outage; 23514: a check). */
  failNext: string | false;
}

/** The in-memory store: a transaction applies all of its writes or none. */
export function memoryStore(): MemoryStore {
  const store: MemoryStore = {
    inbound: [],
    optOuts: new Map(),
    contacts: new Map(),
    outbound: [],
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
      const contacts = new Map(store.contacts);
      const outbound = store.outbound.map((r) => ({ ...r }));
      const events = [...store.events];
      const byId = (id: string) => outbound.find((r) => r.id === id);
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
        optedOutAt(phoneHash) {
          return Promise.resolve(optOuts.get(phoneHash)?.at);
        },
        touchContact(phone, channel, at) {
          const old = contacts.get(phone);
          const window =
            channel === "whatsapp" ? new Date(at.getTime() + 24 * 3600 * 1000) : undefined;
          const later = old === undefined || at >= old.lastInboundAt;
          const windows = [old?.whatsappWindowExpiresAt, window].filter((d) => d !== undefined);
          contacts.set(phone, {
            lastInboundChannel: later ? channel : old.lastInboundChannel,
            lastInboundAt: later ? at : old.lastInboundAt,
            whatsappWindowExpiresAt:
              windows.length === 0
                ? undefined
                : new Date(Math.max(...windows.map((d) => d.getTime()))),
          });
          return Promise.resolve();
        },
        contact(phone) {
          return Promise.resolve(contacts.get(phone));
        },
        finishMedia(providerMessageId, keys) {
          const index = inbound.findIndex(
            (r) => r.providerMessageId === providerMessageId && r.mediaPending,
          );
          const row = inbound[index];
          if (row === undefined) return Promise.resolve(undefined);
          inbound[index] = { ...row, mediaKeys: [...keys], mediaPending: false };
          return Promise.resolve({
            fromE164: row.fromE164,
            channel: row.channel,
            type: row.type,
            textRedacted: row.textRedacted,
            redactionKinds: row.redactionKinds,
          });
        },
        staleMedia(before, limit) {
          return Promise.resolve(
            inbound
              .filter((r) => r.mediaPending && r.receivedAt < before)
              .slice(0, limit)
              .map((r) => r.providerMessageId),
          );
        },
        claimSend(row, at, token) {
          const old = outbound.find((r) => r.idempotencyKey === row.idempotencyKey);
          if (old === undefined) {
            outbound.push({ ...row, status: "sending", claimedAt: at, claimToken: token });
            return Promise.resolve(row.id);
          }
          if (old.status !== "sending" || old.claimToken !== undefined) {
            return Promise.resolve(undefined);
          }
          old.claimedAt = at;
          old.claimToken = token;
          return Promise.resolve(old.id);
        },
        abandonSend(key, before) {
          const row = outbound.find((r) => r.idempotencyKey === key);
          if (
            row?.status !== "sending" ||
            row.claimToken === undefined ||
            row.claimedAt === undefined ||
            row.claimedAt >= before
          ) {
            return Promise.resolve(undefined);
          }
          Object.assign(row, {
            status: "unknown",
            error: "send_unknown",
            claimedAt: undefined,
            claimToken: undefined,
          });
          return Promise.resolve(row.id);
        },
        unconfirmSends(before) {
          let n = 0;
          for (const row of outbound) {
            if (row.status === "sent" && row.sentAt !== undefined && row.sentAt < before) {
              row.status = "unconfirmed";
              n += 1;
            }
          }
          return Promise.resolve(n);
        },
        sendStatus(key) {
          return Promise.resolve(outbound.find((r) => r.idempotencyKey === key)?.status);
        },
        finishSend(id, token, result) {
          const row = byId(id);
          if (row?.status !== "sending" || row.claimToken !== token) {
            return Promise.resolve(false);
          }
          const { at, ...rest } = result;
          Object.assign(row, rest, {
            claimedAt: undefined,
            claimToken: undefined,
            sentAt: result.status === "sent" ? at : undefined,
          });
          return Promise.resolve(true);
        },
        setProviderId(id, providerMessageId) {
          const row = byId(id);
          if (row !== undefined) row.providerMessageId ??= providerMessageId;
          return Promise.resolve();
        },
        releaseSend(id, token) {
          const row = byId(id);
          if (row?.status === "sending" && row.claimToken === token) {
            row.claimedAt = undefined;
            row.claimToken = undefined;
          }
          return Promise.resolve();
        },
        reapSends(before) {
          const reaped: { id: string; error: string }[] = [];
          for (const row of outbound) {
            if (row.status !== "sending" || (row.claimedAt ?? row.createdAt) >= before) continue;
            const claimed = row.claimToken !== undefined;
            row.status = claimed ? "unknown" : "failed";
            row.error = claimed ? "send_unknown" : "provider_unavailable";
            row.claimedAt = undefined;
            row.claimToken = undefined;
            reaped.push({ id: row.id, error: row.error });
          }
          return Promise.resolve(reaped);
        },
        receipt(providerMessageId, status, channel, error, at) {
          const row = outbound.find((r) => r.providerMessageId === providerMessageId);
          if (
            row === undefined ||
            !["sending", "sent", "unconfirmed", "unknown"].includes(row.status) ||
            (row.status === "unconfirmed" && status === "sent")
          ) {
            return Promise.resolve(undefined);
          }
          row.status = status;
          row.channelDelivered = channel ?? row.channelDelivered;
          row.error = error ?? row.error;
          if (status === "delivered") row.deliveredAt = at;
          return Promise.resolve({ id: row.id, toE164: row.toE164, channel: row.channelDelivered });
        },
        writeEvent(envelope) {
          events.push(envelope);
          return Promise.resolve();
        },
      };
      const result = await work(tx);
      store.inbound = inbound;
      store.optOuts = optOuts;
      store.contacts = contacts;
      store.outbound = outbound;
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

/** A bucket that keeps what is put, for tests that do not need real R2. */
export function memoryBucket(): MediaDeps["bucket"] & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    put(key, value) {
      objects.set(key, value);
      return Promise.resolve();
    },
  };
}

/**
 * A test fetch that first builds the Request workerd would, so an init the Workers runtime refuses
 * (`redirect: "error"`, for one) fails here as it does in production, as a rejected fetch.
 */
export function asWorkerd(fetcher: Fetch): Fetch {
  return (input, init) => {
    try {
      new Request(input, init);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new TypeError(String(error)));
    }
    return fetcher(input, init);
  };
}

/** Media deps whose fetch refuses everything unless a test gives its own. */
export function mediaDeps(
  overrides: Partial<MediaDeps> = {},
): MediaDeps & { bucket: ReturnType<typeof memoryBucket> } {
  const { fetch, ...rest } = overrides;
  return {
    bucket: memoryBucket(),
    fetch: asWorkerd(fetch ?? (() => Promise.reject(new Error("no network in tests")))),
    apiKey: "KEYfakefakefakefakefakefakefake0000",
    ourNumber: OUR_NUMBER,
    log: { warn: () => undefined },
    ...rest,
  } as MediaDeps & { bucket: ReturnType<typeof memoryBucket> };
}
