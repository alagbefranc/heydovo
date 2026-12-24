import { messagingGatewayEvents, privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import { beforeEach, describe, expect, it } from "vitest";

import { AppError } from "../src/lib/errors";
import { handleSend } from "../src/outbound";
import { handleClosed, unbuiltErasureTarget } from "../src/privacy";
import type { ErasureDeps, ErasureTarget } from "../src/privacy";
import { RETENTION_KEY, runRetention } from "../src/retention";
import type { RetentionDeps } from "../src/retention";
import type { InboundRow } from "../src/store";
import type { Sender } from "../src/telnyx-send";
import { phoneHash } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY } from "./fake-keys";
import { capturedLogger, memoryBucket, memoryStore, NOW, NUMBER } from "./helpers";
import type { MemoryStore, OutboundRecord } from "./helpers";

const OTHER = "+12045550177";
const USER_ID = "00000000-0000-7000-8000-00000000c105";
const DAY = 86_400_000;

let store: MemoryStore;
let bucket: ReturnType<typeof memoryBucket>;
let lines: string[];
let n = 0;

beforeEach(() => {
  store = memoryStore();
  bucket = memoryBucket();
  lines = [];
  n = 0;
});

function inboundRow(from: string, receivedAt: number, extra: Partial<InboundRow> = {}): InboundRow {
  n += 1;
  const id = `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  return {
    id,
    providerMessageId: `tx-${String(n)}`,
    fromE164: from,
    channel: "sms",
    type: "text",
    textRedacted: "hi",
    redactionKinds: [],
    mediaKeys: [],
    mediaPending: false,
    receivedAt: new Date(receivedAt),
    ...extra,
  };
}

function outboundRow(
  to: string,
  createdAt: number,
  status: OutboundRecord["status"],
): OutboundRecord {
  n += 1;
  return {
    id: `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`,
    idempotencyKey: `send-key-${String(n)}`,
    toE164: to,
    priority: "normal",
    textRedacted: "your order",
    createdAt: new Date(createdAt),
    status,
  };
}

/** Puts a photo in the bucket under the key the copy uses (src/media.ts). */
function photo(row: InboundRow, i = 0): string {
  const key = `inbound/${row.providerMessageId}/${String(i)}`;
  bucket.objects.set(key, new Uint8Array([1]));
  return key;
}

function closed(data: Partial<Record<string, unknown>> = {}) {
  return buildEnvelope(
    userServiceEvents["user.closed"],
    {
      data: {
        userId: USER_ID,
        mode: "delete",
        closedAt: new Date(NOW).toISOString(),
        erasureDueAt: new Date(NOW + 30 * DAY).toISOString(),
        ...data,
      } as never,
      correlationId: "00000000-0000-7000-8000-0000000000c0",
      idempotencyKey: "close-key-0001",
      actor: { kind: "system" },
    },
    () => NOW,
  );
}

function target(answer: Awaited<ReturnType<ErasureTarget["get"]>>) {
  const asked: string[] = [];
  const t: ErasureTarget = {
    get: (userId) => {
      asked.push(userId);
      return Promise.resolve(answer);
    },
  };
  return { t, asked };
}

function erasureDeps(t: ErasureTarget): ErasureDeps {
  const captured = capturedLogger();
  lines = captured.lines;
  return {
    store,
    target: t,
    media: bucket,
    hashKey: FAKE_OPT_OUT_HASH_KEY,
    now: () => NOW,
    log: captured.logger,
  };
}

/** Two numbers' data: ours (NUMBER) and another's, with an opt-out each. */
async function seed() {
  const mine = inboundRow(NUMBER, NOW - DAY, { type: "media", mediaKeys: [] });
  const theirs = inboundRow(OTHER, NOW - DAY);
  mine.mediaKeys = [photo(mine, 0), photo(mine, 1)];
  const theirPhoto = photo(theirs, 0);
  store.inbound = [mine, theirs, inboundRow(NUMBER, NOW - 2 * DAY)];
  store.outbound = [outboundRow(NUMBER, NOW - DAY, "delivered"), outboundRow(OTHER, NOW, "sent")];
  store.contacts.set(NUMBER, { lastInboundChannel: "sms", lastInboundAt: new Date(NOW - DAY) });
  store.contacts.set(OTHER, { lastInboundChannel: "rcs", lastInboundAt: new Date(NOW) });
  const myHash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER);
  const theirHash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, OTHER);
  store.relayUsage = [
    { phoneHash: myHash, day: "2026-12-02" },
    { phoneHash: myHash, day: "2026-12-03" },
    { phoneHash: theirHash, day: "2026-12-03" },
  ];
  store.optOuts.set(myHash, { keyword: "STOP", at: new Date(NOW - DAY) });
  store.optOuts.set(theirHash, { keyword: "STOP", at: new Date(NOW - DAY) });
  return { mine, theirs, theirPhoto, myHash, theirHash };
}

function answers() {
  return store.events.map((e) => parseEvent(privacyEvents["privacy.erasure_completed"], e));
}

describe("erasure on user.closed (D-119, docs/ALGORITHMS.md §22)", () => {
  it("asks user-service, then erases exactly that number's part and answers in the same transaction", async () => {
    const { theirPhoto, myHash, theirHash } = await seed();
    const { t, asked } = target({ phoneE164: NUMBER });
    expect(await handleClosed(erasureDeps(t), closed())).toBe("ack");
    expect(asked).toEqual([USER_ID]);

    expect(store.inbound.map((r) => r.fromE164)).toEqual([OTHER]);
    expect(store.outbound.map((r) => r.toE164)).toEqual([OTHER]);
    expect([...store.contacts.keys()]).toEqual([OTHER]);
    expect(store.relayUsage).toEqual([{ phoneHash: theirHash, day: "2026-12-03" }]);
    // Opt-outs are kept: STOP must keep working.
    expect(store.optOuts.has(myHash)).toBe(true);
    expect(store.optOuts.has(theirHash)).toBe(true);
    // Every photo key of the number's messages, recorded or not, is deleted; the other's stays.
    expect([...bucket.objects.keys()]).toEqual([theirPhoto]);
    const deleted = bucket.deletes.flat();
    expect(deleted).toContain("inbound/tx-1/9");
    expect(deleted.some((k) => k.startsWith("inbound/tx-2/"))).toBe(false);

    const [answer] = answers();
    expect(store.events).toHaveLength(1);
    expect(answer?.ok).toBe(true);
    if (answer?.ok !== true) return;
    expect(answer.event.data).toEqual({ userId: USER_ID, service: "messaging-gateway" });
    expect(answer.event.correlationId).toBe(closed().correlationId);
    // The number never reaches a log or the answer.
    expect(lines.join("\n")).not.toContain(NUMBER);
    expect(JSON.stringify(store.events)).not.toContain(NUMBER);
    expect(lines.join("\n")).toContain('"erasure"');
  });

  it("a replay changes nothing and answers the same", async () => {
    await seed();
    const event = closed();
    const deps = erasureDeps(target({ phoneE164: NUMBER }).t);
    await handleClosed(deps, event);
    const after = JSON.stringify([
      store.inbound,
      store.outbound,
      [...store.contacts],
      store.relayUsage,
    ]);
    expect(await handleClosed(deps, event)).toBe("ack");
    expect(
      JSON.stringify([store.inbound, store.outbound, [...store.contacts], store.relayUsage]),
    ).toBe(after);
    const [first, second] = store.events;
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(second?.data).toEqual(first?.data);
  });

  it("the stand-in fails closed: retried, nothing erased, no answer", async () => {
    await seed();
    const before = JSON.stringify([store.inbound, store.outbound, store.relayUsage]);
    expect(await handleClosed(erasureDeps(unbuiltErasureTarget), closed())).toBe("retry");
    expect(JSON.stringify([store.inbound, store.outbound, store.relayUsage])).toBe(before);
    expect(store.events).toEqual([]);
    expect(bucket.deletes).toEqual([]);
    await expect(unbuiltErasureTarget.get(USER_ID, "c")).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  });

  it("any failure to ask (an error from user-service) is retried with no answer", async () => {
    await seed();
    const failing: ErasureTarget = {
      get: () => Promise.reject(new AppError("UNAVAILABLE", 503, "down")),
    };
    expect(await handleClosed(erasureDeps(failing), closed())).toBe("retry");
    expect(store.events).toEqual([]);
  });

  it("an account with no number: nothing to erase, answered", async () => {
    await seed();
    const before = JSON.stringify([store.inbound, store.outbound, store.relayUsage]);
    expect(await handleClosed(erasureDeps(target({}).t), closed())).toBe("ack");
    expect(JSON.stringify([store.inbound, store.outbound, store.relayUsage])).toBe(before);
    expect(bucket.deletes).toEqual([]);
    expect(answers()[0]?.ok).toBe(true);
  });

  it("NOT_FOUND (no open delete request): nothing erased, no answer, an error logged", async () => {
    await seed();
    const before = JSON.stringify([store.inbound, store.outbound, store.relayUsage]);
    expect(await handleClosed(erasureDeps(target("not_found").t), closed())).toBe("ack");
    expect(JSON.stringify([store.inbound, store.outbound, store.relayUsage])).toBe(before);
    expect(bucket.deletes).toEqual([]);
    expect(store.events).toEqual([]);
    const line = lines.find((l) => l.includes("erasure_not_found"));
    expect(line).toContain('"error"');
    expect(lines.join("\n")).not.toContain(USER_ID);
  });

  it("is bounded by closedAt: a reused number keeps what came after, also on a replay", async () => {
    const { myHash } = await seed();
    const later = inboundRow(NUMBER, NOW + DAY);
    const laterPhoto = photo(later, 0);
    store.inbound.push(later);
    // Outbound: our own copies up to closedAt + 24 h go (D-120,
    // review slice 6), the edge included; one 1 ms later stays.
    store.outbound.push(outboundRow(NUMBER, NOW + DAY, "delivered"));
    store.outbound.push(outboundRow(NUMBER, NOW + DAY + 1, "sent"));
    store.relayUsage.push({ phoneHash: myHash, day: "2026-12-04" });
    const event = closed();
    const deps = erasureDeps(target({ phoneE164: NUMBER }).t);
    expect(await handleClosed(deps, event)).toBe("ack");
    // A later contact row (the number wrote after closing) is kept too.
    store.contacts.set(NUMBER, { lastInboundChannel: "sms", lastInboundAt: new Date(NOW + DAY) });
    expect(await handleClosed(deps, event)).toBe("ack");

    expect(store.inbound.filter((r) => r.fromE164 === NUMBER).map((r) => r.id)).toEqual([later.id]);
    expect(bucket.objects.has(laterPhoto)).toBe(true);
    expect(
      bucket.deletes.flat().some((k) => k.startsWith(`inbound/${later.providerMessageId}/`)),
    ).toBe(false);
    expect(store.outbound.filter((r) => r.toE164 === NUMBER).map((r) => r.status)).toEqual([
      "sent",
    ]);
    expect(store.contacts.has(NUMBER)).toBe(true);
    // The closing day's own usage goes; the next day's stays.
    expect(store.relayUsage.filter((r) => r.phoneHash === myHash).map((r) => r.day)).toEqual([
      "2026-12-04",
    ]);
  });

  it("erases the number's unpublished message.received and secret_exposed events, keeps its opt-outs", async () => {
    const { mine, theirs } = await seed();
    const later = inboundRow(NUMBER, NOW + DAY);
    store.inbound.push(later);
    const envelope = (type: string, data: Record<string, unknown>, at = NOW - DAY) =>
      ({
        id: crypto.randomUUID(),
        type,
        version: 1,
        occurredAt: new Date(at).toISOString(),
        correlationId: "00000000-0000-7000-8000-0000000000c2",
        idempotencyKey: `outbox-key-${type}`,
        actor: { kind: "system" },
        data,
      }) as never;
    store.events = [
      // A photo received before the closing whose copy settled after it: its event is newer.
      envelope(
        "message.received",
        { fromE164: NUMBER, textRedacted: "soup", providerMessageId: mine.providerMessageId },
        NOW + 3_600_000,
      ),
      envelope("security.secret_exposed", { phoneE164: NUMBER, kind: "pin" }),
      envelope("security.secret_exposed", { phoneE164: NUMBER, kind: "otp" }, NOW + DAY),
      envelope("messaging.opted_out", { phoneE164: NUMBER, keyword: "STOP" }),
      envelope("messaging.opted_in", { phoneE164: NUMBER, keyword: "START" }),
      envelope("message.received", {
        fromE164: OTHER,
        textRedacted: "tea",
        providerMessageId: theirs.providerMessageId,
      }),
      envelope(
        "message.received",
        { fromE164: NUMBER, textRedacted: "later", providerMessageId: later.providerMessageId },
        NOW + DAY,
      ),
    ];
    await handleClosed(erasureDeps(target({ phoneE164: NUMBER }).t), closed());
    const left = store.events.map(
      (e) => `${e.type}:${(e.data as { textRedacted?: string }).textRedacted ?? ""}`,
    );
    expect(left).toEqual([
      "security.secret_exposed:",
      "messaging.opted_out:",
      "messaging.opted_in:",
      "message.received:tea",
      "message.received:later",
      "privacy.erasure_completed:",
    ]);
  });

  it("waits while a photo of the number is still being copied", async () => {
    await seed();
    store.inbound.push(inboundRow(NUMBER, NOW, { type: "media", mediaPending: true }));
    expect(await handleClosed(erasureDeps(target({ phoneE164: NUMBER }).t), closed())).toBe(
      "retry",
    );
    expect(store.inbound.filter((r) => r.fromE164 === NUMBER)).toHaveLength(3);
    expect(bucket.deletes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("photos first: a failed R2 delete keeps the rows and sends no answer", async () => {
    await seed();
    bucket.delete = () => Promise.reject(new Error("r2 down"));
    await expect(
      handleClosed(erasureDeps(target({ phoneE164: NUMBER }).t), closed()),
    ).rejects.toThrow();
    expect(store.inbound.filter((r) => r.fromE164 === NUMBER)).toHaveLength(2);
    expect(store.events).toEqual([]);
  });

  it("a message from the number arriving between the photos and the rows: retried, nothing kept half", async () => {
    await seed();
    const realDelete = bucket.delete.bind(bucket);
    bucket.delete = async (keys) => {
      await realDelete(keys);
      store.inbound.push(inboundRow(NUMBER, NOW));
    };
    expect(await handleClosed(erasureDeps(target({ phoneE164: NUMBER }).t), closed())).toBe(
      "retry",
    );
    expect(store.inbound.filter((r) => r.fromE164 === NUMBER)).toHaveLength(3);
    expect(store.events).toEqual([]);
  });

  it("refuses a malformed event without asking anyone (retried into the dead-letter queue)", async () => {
    const { t, asked } = target({ phoneE164: NUMBER });
    expect(await handleClosed(erasureDeps(t), { ...closed(), data: { userId: "x" } })).toBe(
      "retry",
    );
    expect(asked).toEqual([]);
    expect(store.events).toEqual([]);
    expect(lines.join("\n")).toContain("erasure_invalid");
  });

  it("refuses a number from user-service that is not E.164", async () => {
    await seed();
    expect(await handleClosed(erasureDeps(target({ phoneE164: "2045550123" }).t), closed())).toBe(
      "retry",
    );
    expect(store.events).toEqual([]);
  });
});

describe("a send in flight while its number is erased", () => {
  it("acks once Telnyx took it, without recreating the row or looping", async () => {
    const send = buildEnvelope(
      messagingGatewayEvents["message.send"],
      {
        data: { toE164: NUMBER, text: "Your order is ready", priority: "normal", channel: "sms" },
        correlationId: "00000000-0000-7000-8000-0000000000c1",
        idempotencyKey: "send-key-inflight",
        actor: { kind: "system" },
      },
      () => NOW,
    );
    const erase: Sender["sms"] = async () => {
      // Erasure runs while Telnyx holds the text.
      await handleClosed(erasureDeps(target({ phoneE164: NUMBER }).t), closed());
      return {
        ok: true,
        providerMessageId: "00000000-0000-4000-8000-00000000f00d",
        channel: "sms",
      };
    };
    const sender: Sender = {
      sms: erase,
      rcs: () => Promise.reject(new Error("unused")),
      whatsapp: () => Promise.reject(new Error("unused")),
      whatsappTemplate: () => Promise.reject(new Error("unused")),
    };
    const captured = capturedLogger();
    const result = await handleSend(
      {
        store,
        now: () => NOW,
        log: captured.logger,
        optOutKey: FAKE_OPT_OUT_HASH_KEY,
        sender,
        templates: {},
        ownNumbers: [],
      },
      send,
      1,
    );
    expect(result).toBe("ack");
    expect(store.outbound).toEqual([]);
    // Only the erasure's answer: no message.failed, no message.delivered.
    expect(store.events.map((e) => e.type)).toEqual(["privacy.erasure_completed"]);
    expect(captured.lines.join("\n")).toContain("send_claim_lost");
  });
});

describe("the daily retention job (docs/ALGORITHMS.md §22: 12 months; relay_usage 30 days)", () => {
  const YEAR_AGO = Date.UTC(2025, 11, 3, 12, 0, 0); // NOW less 12 months

  function retentionDeps(
    state = new Map<string, string>(),
    now = NOW,
  ): RetentionDeps & {
    state: { map: Map<string, string> };
  } {
    const captured = capturedLogger();
    lines = captured.lines;
    return {
      store,
      media: bucket,
      state: {
        map: state,
        get: (key: string) => Promise.resolve(state.get(key) ?? null),
        put: (key: string, value: string) => {
          state.set(key, value);
          return Promise.resolve();
        },
      },
      now: () => now,
      log: captured.logger,
    };
  }

  it("runs once a day: when its last full run is missing or over 24 hours old", async () => {
    const state = new Map<string, string>();
    expect(await runRetention(retentionDeps(state))).toBe("done");
    expect(state.get(RETENTION_KEY)).toBe(new Date(NOW).toISOString());
    expect(await runRetention(retentionDeps(state, NOW + DAY))).toBe("not_due");
    expect(await runRetention(retentionDeps(state, NOW + DAY + 60_000))).toBe("done");
    expect(state.get(RETENTION_KEY)).toBe(new Date(NOW + DAY + 60_000).toISOString());
  });

  it("deletes only what is older than 12 months (the edge kept) and relay_usage older than 30 days", async () => {
    const edge = inboundRow(NUMBER, YEAR_AGO);
    const old = inboundRow(NUMBER, YEAR_AGO - 1);
    photo(old, 0);
    const keptPhoto = photo(edge, 0);
    store.inbound = [edge, old];
    store.outbound = [
      outboundRow(NUMBER, YEAR_AGO, "delivered"),
      outboundRow(NUMBER, YEAR_AGO - 1, "delivered"),
    ];
    store.contacts.set(NUMBER, { lastInboundChannel: "sms", lastInboundAt: new Date(YEAR_AGO) });
    store.contacts.set(OTHER, { lastInboundChannel: "sms", lastInboundAt: new Date(YEAR_AGO - 1) });
    store.relayUsage = [
      { phoneHash: "a".repeat(64), day: "2026-11-03" },
      { phoneHash: "a".repeat(64), day: "2026-11-02" },
    ];
    const hash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER);
    store.optOuts.set(hash, { keyword: "STOP", at: new Date(YEAR_AGO - 400 * DAY) });

    expect(await runRetention(retentionDeps())).toBe("done");
    expect(store.inbound.map((r) => r.id)).toEqual([edge.id]);
    expect([...bucket.objects.keys()]).toEqual([keptPhoto]);
    expect(store.outbound.map((r) => r.createdAt.getTime())).toEqual([YEAR_AGO]);
    expect([...store.contacts.keys()]).toEqual([NUMBER]);
    expect(store.relayUsage.map((r) => r.day)).toEqual(["2026-11-03"]);
    // Never opt-outs.
    expect(store.optOuts.has(hash)).toBe(true);
  });

  it("deletes only sends in a final status, never one sending or sent", async () => {
    const statuses = [
      "sending",
      "sent",
      "delivered",
      "failed",
      "unconfirmed",
      "refused",
      "unknown",
    ] as const;
    store.outbound = statuses.map((s) => outboundRow(NUMBER, YEAR_AGO - DAY, s));
    await runRetention(retentionDeps());
    expect(store.outbound.map((r) => r.status)).toEqual(["sending", "sent"]);
  });

  it("never deletes a message whose photos are still being copied", async () => {
    store.inbound = [inboundRow(NUMBER, YEAR_AGO - DAY, { mediaPending: true })];
    await runRetention(retentionDeps());
    expect(store.inbound).toHaveLength(1);
  });

  it("photos before rows: a failed R2 delete keeps the rows and the day is not marked done", async () => {
    const old = inboundRow(NUMBER, YEAR_AGO - DAY);
    photo(old);
    store.inbound = [old];
    bucket.delete = () => Promise.reject(new Error("r2 down"));
    const state = new Map<string, string>();
    await expect(runRetention(retentionDeps(state))).rejects.toThrow();
    expect(store.inbound).toHaveLength(1);
    expect(state.has(RETENTION_KEY)).toBe(false);
  });

  it("a failing R2 does not hold back the other tables", async () => {
    const old = inboundRow(NUMBER, YEAR_AGO - DAY);
    store.inbound = [old];
    store.outbound = [outboundRow(NUMBER, YEAR_AGO - DAY, "delivered")];
    store.contacts.set(NUMBER, {
      lastInboundChannel: "sms",
      lastInboundAt: new Date(YEAR_AGO - 1),
    });
    store.relayUsage = [{ phoneHash: "a".repeat(64), day: "2026-01-01" }];
    bucket.delete = () => Promise.reject(new Error("r2 down"));
    await expect(runRetention(retentionDeps())).rejects.toThrow();
    expect(store.inbound).toHaveLength(1);
    expect(store.outbound).toEqual([]);
    expect(store.contacts.size).toBe(0);
    expect(store.relayUsage).toEqual([]);
  });

  it("works in bounded batches; the rest waits for the next run, and the day is marked only when done", async () => {
    store.inbound = Array.from({ length: 450 }, (_, i) => inboundRow(NUMBER, YEAR_AGO - DAY - i));
    store.outbound = Array.from({ length: 1001 }, () =>
      outboundRow(NUMBER, YEAR_AGO - DAY, "delivered"),
    );
    const state = new Map<string, string>();

    expect(await runRetention(retentionDeps(state))).toBe("more");
    expect(store.inbound).toHaveLength(50);
    expect(store.outbound).toHaveLength(1);
    expect(bucket.deletes.every((keys) => keys.length <= 1000)).toBe(true);
    expect(bucket.deletes).toHaveLength(4);
    // Oldest first.
    expect(store.inbound.every((r) => r.receivedAt.getTime() > YEAR_AGO - DAY - 50)).toBe(true);
    expect(state.has(RETENTION_KEY)).toBe(false);

    expect(await runRetention(retentionDeps(state, NOW + 60_000))).toBe("done");
    expect(store.inbound).toEqual([]);
    expect(store.outbound).toEqual([]);
    expect(state.has(RETENTION_KEY)).toBe(true);
  });

  it("inbound alone past its bound is not marked done either", async () => {
    store.inbound = Array.from({ length: 401 }, (_, i) => inboundRow(NUMBER, YEAR_AGO - DAY - i));
    const state = new Map<string, string>();
    expect(await runRetention(retentionDeps(state))).toBe("more");
    expect(store.inbound).toHaveLength(1);
    expect(state.has(RETENTION_KEY)).toBe(false);
  });

  it("logs counts only: never a number, a text or a key", async () => {
    const old = inboundRow(NUMBER, YEAR_AGO - DAY, { textRedacted: "secret soup" });
    photo(old);
    store.inbound = [old];
    store.contacts.set(NUMBER, {
      lastInboundChannel: "sms",
      lastInboundAt: new Date(YEAR_AGO - 1),
    });
    await runRetention(retentionDeps());
    const log = lines.join("\n");
    expect(log).toContain('"retention"');
    expect(log).toContain('"inbound":1');
    expect(log).not.toContain(NUMBER);
    expect(log).not.toContain("secret soup");
    expect(log).not.toContain("inbound/");
    expect(log).not.toContain(old.providerMessageId);
  });
});
