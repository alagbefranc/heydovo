import { userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { CHARGEBACK_WINDOW_MS, evidenceCutoff } from "../src/jobs";
import { uuidv7 } from "../src/lib/ids";
import { approval, DAY, key, meta, order, OTHER_USER, setup, staff, USER, VENDOR } from "./helpers";
import type { T } from "./helpers";

const openWithPhoto = async (t: T, userId = USER) => {
  const orderId = await order(t, { userId });
  const photo = t.photo("order", orderId);
  const out = (await t.h.openDispute(
    {
      userId,
      refType: "order",
      refId: orderId,
      reason: "damaged",
      description: "Crushed eggs",
      evidenceKeys: [photo],
      idempotencyKey: key(),
    },
    meta(),
  )) as { disputeId: string };
  return { orderId, disputeId: out.disputeId, photo };
};

const decide = (t: T, disputeId: string) =>
  t.h.resolveDispute(
    {
      disputeId,
      outcome: "partial_refund",
      refundCents: 600,
      liable: "vendor",
      note: "Eggs",
      actor: staff("finance"),
      approvalIds: [approval(1)],
      idempotencyKey: key(),
    },
    meta(),
  );

const close = (t: T, userId = USER) =>
  t.deliver(userServiceEvents["user.closed"], {
    userId,
    mode: "delete",
    closedAt: new Date(t.deps.now()).toISOString(),
    erasureDueAt: new Date(t.deps.now() + 30 * DAY).toISOString(),
  });

const chargeback = (t: T, refId: string, userId = USER) =>
  t.deliver(walletPaymentsEvents["chargeback.opened"], {
    caseId: uuidv7(),
    userId,
    refType: "order",
    refId,
    amountCents: 2750,
    evidenceDueAt: new Date(t.deps.now() + 10 * DAY).toISOString(),
  });

/** A dispute closed now, with this many photos, straight into the store. */
const decided = (t: T, photos: number, userId?: string) => {
  const refId = uuidv7();
  const at = new Date(t.deps.now());
  t.memory.state.disputes.push({
    id: uuidv7(),
    refType: "order",
    refId,
    ...(userId === undefined ? {} : { userId }),
    vendorId: VENDOR,
    reason: "damaged",
    evidenceKeys: Array.from({ length: photos }, (_, n) => t.photo("order", refId, n)),
    status: "rejected",
    vendorDueAt: at,
    slaDueAt: at,
    createdAt: at,
    updatedAt: at,
    resolvedAt: at,
  });
};

/**
 * Stand-in tests kept (D-126 item 3), for a reason the real stack cannot reach yet: R2, r2-backup
 * and the database cannot be made to fail (or r2-backup to be slow) on demand locally, and nothing
 * local enforces Cloudflare's limit of 32 calls to other Workers. Everything else this file held
 * (events, erasure, legal holds, the chargeback window, retention) runs against the real Worker,
 * Postgres, R2 and r2-backup in test/integration/privacy.test.ts.
 */

describe("erasure faults (stand-ins)", () => {
  it("changes nothing in the database when R2 fails, and the daily job retries", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.r2Fails = true;
    await close(t);
    expect(t.memory.state.disputes[0]?.description).toBe("Crushed eggs");
    expect(t.lines.some((l) => l.includes("erasure_failed"))).toBe(true);
    t.control.r2Fails = false;
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.disputes[0]?.description).toBeUndefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("does not complete when the backup copies cannot be erased, and keeps the originals", async () => {
    const t = setup();
    const { disputeId, photo } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.copiesFail = true;
    await close(t);
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    // The originals go last, so a hold that comes before the retry still finds them.
    expect(t.objects.has(photo)).toBe(true);
    t.control.copiesFail = false;
    await t.h.runDaily(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
    expect(t.objects.has(photo)).toBe(false);
  });

  it("a chargeback that lands while the backup copies go holds the erasure and the originals", async () => {
    const t = setup();
    const { orderId, disputeId, photo } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.onErase = () => chargeback(t, orderId);
    await close(t);
    expect(t.copiesErased).toHaveLength(1);
    expect(t.objects.has(photo)).toBe(true);
    expect(t.memory.state.disputes[0]).toMatchObject({ userId: USER, evidenceKeys: [photo] });
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
  });
});

describe("an erasure with many old photos (stand-ins)", () => {
  it("leaves them all to the daily job rather than take more than 3 of a queue run's 32 calls", async () => {
    const t = setup();
    for (let d = 0; d < 11; d += 1) decided(t, 30, USER);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    await close(t);
    expect(t.copiesErased).toEqual([]);
    expect(t.objects.size).toBe(330);
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    await t.h.runDaily(uuidv7());
    expect(t.copiesErased).toHaveLength(4);
    expect(t.objects.size).toBe(0);
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });
});

describe("the daily job's parts (stand-ins)", () => {
  it.each(["r2Fails", "copiesFail"] as const)(
    "a failing evidence deletion (%s) stops neither the day's erasures nor the keyed purge",
    async (fault) => {
      const t = setup();
      const old = await openWithPhoto(t, OTHER_USER);
      await decide(t, old.disputeId);
      t.advance(25 * 31 * DAY);
      // Held by its open dispute when the account closes; decided since, so the daily job's to do.
      const recent = await openWithPhoto(t);
      await close(t);
      await decide(t, recent.disputeId);
      const oldKeyed = () =>
        [...t.memory.state.keyed.values()].filter((k) => k.at < t.deps.now() - 30 * DAY);
      expect(oldKeyed()).not.toHaveLength(0);

      t.control[fault] = true;
      // Every part ran; then the run itself fails, so Cloudflare shows the day's cron as failed.
      await expect(t.h.runDaily(uuidv7())).rejects.toThrow(/^daily job failed: expired_evidence$/);
      expect(t.events("privacy.erasure_completed")).toHaveLength(1);
      expect(oldKeyed()).toHaveLength(0);
      const failed = t.lines.filter((l) => l.includes("daily_part_failed"));
      expect(failed).toHaveLength(1);
      expect(JSON.parse(failed[0] ?? "{}")).toMatchObject({
        level: "error",
        part: "expired_evidence",
        errorType: "Error",
      });
      // Nothing is marked gone, so the next day's run takes it again.
      const dispute = () => t.memory.state.disputes.find((d) => d.id === old.disputeId);
      expect(dispute()).toMatchObject({ evidenceKeys: [old.photo] });
      expect(dispute()?.evidenceErasedAt).toBeUndefined();
      expect(t.objects.has(old.photo)).toBe(true);
      t.control[fault] = false;
      await t.h.runDaily(uuidv7());
      expect(dispute()?.evidenceErasedAt).toBeDefined();
      expect(t.objects.has(old.photo)).toBe(false);
      expect(t.copiesErased.at(-1)?.keys).toEqual([old.photo]);
    },
  );
});

describe("the daily job's failures and limits (stand-ins)", () => {
  const database = () => Object.assign(new Error("terminating connection"), { code: "57P01" });

  it("logs each failed part with its SQLSTATE, never the message, then fails the run", async () => {
    const t = setup();
    t.deps.store = { tx: () => Promise.reject(database()) };
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow(
      "daily job failed: expired_evidence, pending_erasures, keyed_answers",
    );
    const failed = t.lines.filter((l) => l.includes("daily_part_failed"));
    expect(failed.map((l) => JSON.parse(l) as unknown)).toMatchObject([
      { level: "error", part: "expired_evidence", errorType: "Error", sqlState: "57P01" },
      { level: "error", part: "pending_erasures", errorType: "Error", sqlState: "57P01" },
      { level: "error", part: "keyed_answers", errorType: "Error", sqlState: "57P01" },
    ]);
    expect(t.lines.join("\n")).not.toContain("terminating");
  });

  it("logs a failed erasure with its SQLSTATE and the part with how many failed, then fails the run", async () => {
    const t = setup();
    const store = t.deps.store;
    t.deps.store = {
      tx: (actor, work, access) =>
        access === "write" ? Promise.reject(database()) : store.tx(actor, work, access),
    };
    t.memory.state.erasures.push(
      { userId: USER, requestedAt: new Date(t.deps.now()) },
      { userId: OTHER_USER, requestedAt: new Date(t.deps.now()) },
    );
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow(/pending_erasures/);
    const lines = t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.filter((l) => l["message"] === "erasure_failed")).toMatchObject([
      { level: "error", errorType: "Error", sqlState: "57P01" },
      { level: "error", errorType: "Error", sqlState: "57P01" },
    ]);
    expect(
      lines.find((l) => l["message"] === "daily_part_failed" && l["part"] === "pending_erasures"),
    ).toMatchObject({ failed: 2 });
    expect(t.lines.join("\n")).not.toMatch(new RegExp(`${USER}|${OTHER_USER}`));
  });

  it("stops before Cloudflare's 32 calls to other Workers, with no original lost, and goes on the next day", async () => {
    const t = setup();
    // 3,600 photos whose time is up, and 15 customers waiting to be erased with 150 old ones each.
    for (let n = 0; n < 1_200; n += 1) decided(t, 3);
    for (let n = 0; n < 15; n += 1) {
      const userId = uuidv7();
      for (let d = 0; d < 5; d += 1) decided(t, 30, userId);
      t.memory.state.erasures.push({ userId, requestedAt: new Date(t.deps.now()) });
    }
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    const photos = t.objects.size;
    t.control.callsLeft = 32;
    await t.h.runDaily(uuidv7());
    expect(t.copiesErased.length).toBeGreaterThan(0);
    // A photo has its original until its copies are gone, and both go in the same run.
    expect(photos - t.objects.size).toBe(t.copiesErased.flatMap((c) => c.keys).length);
    const backlog = t.lines.filter((l) => l.includes("daily_backlog"));
    expect(backlog.map((l) => (JSON.parse(l) as { part: string }).part)).toEqual([
      "expired_evidence",
      "pending_erasures",
    ]);
    for (let day = 0; day < 10 && t.objects.size > 0; day += 1) {
      t.control.callsLeft = 32;
      await t.h.runDaily(uuidv7());
    }
    expect(t.objects.size).toBe(0);
    expect(t.events("privacy.erasure_completed")).toHaveLength(15);
  });
});

describe("retention", () => {
  it("a chargeback that lands while the backup copies go keeps the originals", async () => {
    const t = setup();
    const { orderId, disputeId, photo } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(25 * 31 * DAY);
    t.control.onErase = () => chargeback(t, orderId);
    await t.h.runDaily(uuidv7());
    expect(t.copiesErased).toHaveLength(1);
    expect(t.objects.has(photo)).toBe(true);
    expect(t.memory.state.disputes[0]).toMatchObject({ evidenceKeys: [photo] });
  });

  it("computes the cutoff as 24 calendar months", () => {
    expect(evidenceCutoff(Date.parse("2026-12-02T12:00:00Z")).toISOString()).toBe(
      "2024-12-02T12:00:00.000Z",
    );
  });
});
