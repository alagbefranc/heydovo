import { messagingGatewayEvents, privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSend } from "../src/outbound";
import { handleClosed as handle } from "../src/privacy";
import type { ErasureDeps, ErasureTarget } from "../src/privacy";
import { RETENTION_KEY, runRetention } from "../src/retention";
import type { RetentionDeps } from "../src/retention";
import type { InboundRow } from "../src/store";
import type { Sender } from "../src/telnyx-send";
import { userServiceErasureTarget } from "../src/user-service";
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

/** One delivery of an event sent at `sentAt` (when the queue took it). */
const handleClosed = (deps: ErasureDeps, body: unknown, sentAt = NOW) =>
  handle(deps, body, new Date(sentAt));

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

  it("refuses a closing dated after the event was sent, on every delivery: nobody asked, nothing erased, no answer", async () => {
    await seed();
    const HOUR = DAY / 24;
    const { t, asked } = target({ phoneE164: NUMBER });
    // Someone else's message, once the number is theirs.
    store.inbound.push(inboundRow(NUMBER, NOW + HOUR));
    const before = JSON.stringify([store.inbound, store.outbound, store.relayUsage]);
    const future = closed({ closedAt: new Date(NOW + 3 * HOUR).toISOString() });
    // Also on a later delivery, when that date has gone by: the retries reach 17 hours.
    for (const now of [NOW, NOW + 5 * HOUR]) {
      expect(await handleClosed({ ...erasureDeps(t), now: () => now }, future)).toBe("retry");
      expect(lines.find((l) => l.includes("erasure_future_closing"))).toContain('"level":"error"');
      expect(lines.join("\n")).not.toContain(USER_ID);
    }
    expect(asked).toEqual([]);
    expect(JSON.stringify([store.inbound, store.outbound, store.relayUsage])).toBe(before);
    expect(bucket.deletes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("allows the two clocks to differ by five minutes, not more", async () => {
    const { t } = target({ phoneE164: NUMBER });
    const ahead = (ms: number) => closed({ closedAt: new Date(NOW + ms).toISOString() });
    expect(await handleClosed(erasureDeps(t), ahead(5 * 60_000))).toBe("ack");
    expect(await handleClosed(erasureDeps(t), ahead(5 * 60_000 + 1))).toBe("retry");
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
});

/**
 * Every answer user-service can give, through the packages/sdk client the Worker uses. The binding is
 * a stub that answers as Workers RPC does (a refusal is an error carrying `code` and `status`); the
 * real one is in test/integration/erasure.test.ts.
 */
describe("what user-service answers about the number to erase (D-119, D-230)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const refusal = (code: string, status: number) =>
    Object.assign(new Error("refused"), { code, status });

  function userService(answer: () => unknown) {
    const asked: unknown[] = [];
    const stub: RpcStub = {
      getErasureTarget: (input, meta) => {
        asked.push([input, meta]);
        return answer();
      },
    };
    return { asked, deps: erasureDeps(userServiceErasureTarget(stub)) };
  }

  const held = () =>
    JSON.stringify([store.inbound, store.outbound, [...store.contacts], store.relayUsage]);

  /** Nothing erased, nothing answered: the request stays open at user-service, and shows there. */
  function expectUntouched(before: string) {
    expect(held()).toBe(before);
    expect(bucket.deletes).toEqual([]);
    expect(store.events).toEqual([]);
  }

  it("a number: asked once, for this account under the closing's correlation id, then erased and answered", async () => {
    await seed();
    const { asked, deps } = userService(() => ({ phoneE164: NUMBER }));
    expect(await handleClosed(deps, closed())).toBe("ack");
    expect(asked).toEqual([
      [{ userId: USER_ID }, { correlationId: "00000000-0000-7000-8000-0000000000c0" }],
    ]);
    expect(store.inbound.map((r) => r.fromE164)).toEqual([OTHER]);
    expect(answers().map((a) => a.ok)).toEqual([true]);
  });

  it("no number (none held, or we have answered already): nothing erased, answered", async () => {
    await seed();
    const before = held();
    const { asked, deps } = userService(() => ({}));
    expect(await handleClosed(deps, closed())).toBe("ack");
    expect(asked).toHaveLength(1);
    expect(held()).toBe(before);
    expect(bucket.deletes).toEqual([]);
    expect(answers().map((a) => a.ok)).toEqual([true]);
  });

  it("NOT_FOUND (no open delete request): asked once, not retried, nothing erased, no answer, an error logged", async () => {
    await seed();
    const before = held();
    const { asked, deps } = userService(() => Promise.reject(refusal("NOT_FOUND", 404)));
    expect(await handleClosed(deps, closed())).toBe("ack");
    expect(asked).toHaveLength(1);
    expectUntouched(before);
    expect(lines.find((l) => l.includes("erasure_not_found"))).toContain('"level":"error"');
    expect(lines.join("\n")).not.toContain(USER_ID);
  });

  it.each([
    ["UNAVAILABLE", () => Promise.reject(refusal("UNAVAILABLE", 503)), 3, "UNAVAILABLE"],
    ["a lost connection", () => Promise.reject(new Error("Network lost")), 3, "UNAVAILABLE"],
    ["its own bug", () => Promise.reject(refusal("INTERNAL_ERROR", 500)), 1, "INTERNAL_ERROR"],
  ])("%s: retried by the queue, nothing erased, no answer", async (_name, answer, asks, code) => {
    await seed();
    const before = held();
    const { asked, deps } = userService(answer);
    expect(await handleClosed(deps, closed())).toBe("retry");
    expect(asked).toHaveLength(asks);
    expectUntouched(before);
    const line = lines.find((l) => l.includes("erasure_target_unavailable"));
    expect(line).toContain(`"code":"${code}"`);
  });

  it("no answer at all: given up after three tries of 3 seconds, then retried by the queue", async () => {
    await seed();
    const before = held();
    const { asked, deps } = userService(() => new Promise(() => undefined));
    vi.useFakeTimers();
    const done = handleClosed(deps, closed());
    // Three tries of 3 s and the sdk's two short pauses (at most 100 and 200 ms).
    await vi.advanceTimersByTimeAsync(9_300);
    expect(await done).toBe("retry");
    expect(asked).toHaveLength(3);
    expectUntouched(before);
  });

  it("without the USER_SERVICE binding it fails closed: retried, nothing erased, no answer", async () => {
    await seed();
    const before = held();
    const deps = erasureDeps(userServiceErasureTarget(undefined as unknown as RpcStub));
    expect(await handleClosed(deps, closed())).toBe("retry");
    expectUntouched(before);
    expect(lines.join("\n")).toContain("erasure_target_unavailable");
  });

  // Whatever this service's own E.164 check refused before the client checked the contract.
  it.each([
    ["no plus", { phoneE164: "2045550123" }],
    ["a zero first", { phoneE164: "+02045550123" }],
    ["six digits", { phoneE164: "+120455" }],
    ["sixteen digits", { phoneE164: "+1204555012345678" }],
    ["spaces", { phoneE164: "+1 204 555 0123" }],
    ["a line end", { phoneE164: `${NUMBER}\n` }],
    ["two numbers", { phoneE164: `${NUMBER}\n${OTHER}` }],
    ["other digits", { phoneE164: "+1٢٠٤٥٥٥٠١٢٣" }],
    ["an empty number", { phoneE164: "" }],
    ["null", { phoneE164: null }],
    ["not a string", { phoneE164: 12045550123 }],
    ["no object", undefined],
  ])(
    "an answer that breaks the contract (%s) is never used: retried, nothing erased, no answer",
    async (_name, answer) => {
      await seed();
      const before = held();
      const { asked, deps } = userService(() => answer);
      expect(await handleClosed(deps, closed())).toBe("retry");
      expect(asked).toHaveLength(1);
      expectUntouched(before);
      const log = lines.join("\n");
      expect(log).toContain('"code":"INTERNAL_ERROR"');
      expect(log).not.toContain("20455");
    },
  );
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
