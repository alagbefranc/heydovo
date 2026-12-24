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
/** The Blooio line's own number, made up too. */
export const LINE_NUMBER = "+12045550190";
/** The messaging profile the fake config names (test/fake-keys.ts). */
export const PROFILE_ID = "00000000-0000-4000-8000-0000000000aa";
export const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

const hexBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

const PKCS8_ED25519 = "302e020100300506032b657004220420";

/**
 * A store or log lines as text to look for a secret in, without random ids: a UUID can hold any four
 * digits by chance (`…-a686-4111709366ec` failed CI once), and so can a hash. Only those two exact
 * shapes are taken out, and a hash only with a letter in it, so digits anywhere else stay.
 */
export const withoutIds = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b(?=[0-9]*[a-f])[0-9a-f]{64}\b/g, "<hash>");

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
  /** relay_usage rows (slice 4's table; the relay's own tests use their own store). */
  relayUsage: { phoneHash: string; day: string }[];
  /** Makes the next transaction fail with this SQLSTATE (08006: an outage; 23514: a check). */
  failNext: string | false;
}

/** The statuses retention may delete (src/db.ts RETAIN_OUTBOUND_SQL): never sending or sent. */
const FINAL = new Set<OutboundStatus>(["delivered", "failed", "unconfirmed", "refused", "unknown"]);

/** The in-memory store: a transaction applies all of its writes or none. */
export function memoryStore(): MemoryStore {
  const store: MemoryStore = {
    inbound: [],
    optOuts: new Map(),
    contacts: new Map(),
    outbound: [],
    events: [],
    relayUsage: [],
    failNext: false,
    async tx(work) {
      const failure = store.failNext;
      if (failure !== false) {
        store.failNext = false;
        throw Object.assign(new Error("database error"), { code: failure });
      }
      let inbound = [...store.inbound];
      const optOuts = new Map(store.optOuts);
      const contacts = new Map(store.contacts);
      let outbound = store.outbound.map((r) => ({ ...r }));
      let events = [...store.events];
      let relayUsage = [...store.relayUsage];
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
        countDay(phone, since, updates) {
          return Promise.resolve(
            outbound.filter(
              (r) =>
                r.toE164 === phone &&
                r.createdAt > since &&
                r.priority !== "high" &&
                r.idempotencyKey.startsWith("ao-ev-") === updates &&
                r.status !== "refused" &&
                r.error !== "rate_limited",
            ).length,
          );
        },
        sendCounts(since) {
          const per = new Map<string, number>();
          let stopped = 0;
          for (const r of outbound) {
            if (r.createdAt <= since || r.status === "refused") continue;
            if (r.error === "rate_limited") stopped += 1;
            else per.set(r.toE164, (per.get(r.toE164) ?? 0) + 1);
          }
          const counts = [...per.values()];
          return Promise.resolve({
            total: counts.reduce((sum, count) => sum + count, 0),
            most: Math.max(0, ...counts),
            stopped,
          });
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
        inboundFrom(phone, closedAt) {
          return Promise.resolve(
            inbound
              .filter((r) => r.fromE164 === phone && r.receivedAt <= closedAt)
              .map((r) => ({
                providerMessageId: r.providerMessageId,
                mediaPending: r.mediaPending,
              })),
          );
        },
        eraseNumber(phone, hash, { closedAt, outboundUntil }) {
          const mine = (r: InboundRow) => r.fromE164 === phone && r.receivedAt <= closedAt;
          const gone = inbound.filter(mine);
          const goneIds = new Set(gone.map((r) => r.providerMessageId));
          inbound = inbound.filter((r) => !mine(r));
          const outboundBefore = outbound.length;
          outbound = outbound.filter((r) => !(r.toE164 === phone && r.createdAt <= outboundUntil));
          const contact = contacts.get(phone);
          const contactGone = contact !== undefined && contact.lastInboundAt <= closedAt;
          if (contactGone) contacts.delete(phone);
          const usageBefore = relayUsage.length;
          relayUsage = relayUsage.filter(
            (r) => !(r.phoneHash === hash && r.day <= closedAt.toISOString().slice(0, 10)),
          );
          const eventsBefore = events.length;
          events = events.filter((e) => {
            const data = e.data as {
              fromE164?: string;
              phoneE164?: string;
              providerMessageId?: string;
            };
            const received =
              e.type === "message.received" &&
              data.fromE164 === phone &&
              goneIds.has(data.providerMessageId ?? "");
            const exposed =
              e.type === "security.secret_exposed" &&
              data.phoneE164 === phone &&
              Date.parse(e.occurredAt) <= closedAt.getTime();
            return !(received || exposed);
          });
          return Promise.resolve({
            inbound: gone.length,
            inboundIds: [...goneIds],
            outbound: outboundBefore - outbound.length,
            contacts: contactGone ? 1 : 0,
            relayUsage: usageBefore - relayUsage.length,
            outbox: eventsBefore - events.length,
          });
        },
        oldInbound(before, limit) {
          return Promise.resolve(
            inbound
              .filter((r) => r.receivedAt < before && !r.mediaPending)
              .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
              .slice(0, limit)
              .map((r) => r.providerMessageId),
          );
        },
        deleteInbound(ids, before) {
          const n = inbound.length;
          inbound = inbound.filter(
            (r) => !(ids.includes(r.providerMessageId) && r.receivedAt < before && !r.mediaPending),
          );
          return Promise.resolve(n - inbound.length);
        },
        deleteOldOutbound(before, limit) {
          const doomed = new Set(
            outbound
              .filter((r) => r.createdAt < before && FINAL.has(r.status))
              .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
              .slice(0, limit),
          );
          outbound = outbound.filter((r) => !doomed.has(r));
          return Promise.resolve(doomed.size);
        },
        deleteOldContacts(before, limit) {
          const doomed = [...contacts.entries()]
            .filter(([, c]) => c.lastInboundAt < before)
            .sort((a, b) => a[1].lastInboundAt.getTime() - b[1].lastInboundAt.getTime())
            .slice(0, limit);
          for (const [phone] of doomed) contacts.delete(phone);
          return Promise.resolve(doomed.length);
        },
        deleteOldRelayUsage(beforeDay, limit) {
          const doomed = new Set(
            relayUsage
              .filter((r) => r.day < beforeDay)
              .sort((a, b) => a.day.localeCompare(b.day))
              .slice(0, limit),
          );
          relayUsage = relayUsage.filter((r) => !doomed.has(r));
          return Promise.resolve(doomed.size);
        },
      };
      const result = await work(tx);
      store.inbound = inbound;
      store.optOuts = optOuts;
      store.contacts = contacts;
      store.outbound = outbound;
      store.events = events;
      store.relayUsage = relayUsage;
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

/** A bucket that keeps what is put, for tests that do not need real R2; `deletes` records each delete call's keys. */
export function memoryBucket(): MediaDeps["bucket"] & {
  objects: Map<string, Uint8Array>;
  deletes: string[][];
  delete(keys: string[]): Promise<void>;
} {
  const objects = new Map<string, Uint8Array>();
  const deletes: string[][] = [];
  return {
    objects,
    deletes,
    put(key, value) {
      objects.set(key, value);
      return Promise.resolve();
    },
    delete(keys) {
      deletes.push([...keys]);
      for (const key of keys) objects.delete(key);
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
