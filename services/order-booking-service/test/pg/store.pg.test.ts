import { describe, expect, it } from "vitest";

import { KEYED_SQL, postgresStore, urlConnect, withActor } from "../../src/db";
import { uuidv7 } from "../../src/lib/ids";
import type { Actor, OrderRow, Store } from "../../src/store";
import { at, order, ref } from "./rows";

/**
 * The Postgres store against a real database: the repository's migrations, the service's own
 * role svc_orders_app, real RLS, constraints and row locks (scripts/test-pg.sh). No stand-ins.
 */
const URL = process.env["ORDERS_TEST_DATABASE_URL"];
// Skipped, and named so in the report, without a database: run scripts/test-pg.sh.
const pg = describe.skipIf(URL === undefined);

const store = (): Store => postgresStore(urlConnect(URL ?? ""));
const SYSTEM: Actor = { kind: "system" };
const user = (userId: string): Actor => ({ kind: "user", userId });
const vendor = (vendorId: string, vendorStatus = "approved"): Actor => ({
  kind: "vendor",
  vendorId,
  vendorStatus,
  vendorRole: "staff",
});
const insert = (s: Store, actor: Actor, row: OrderRow) =>
  s.tx(actor, (tx) => tx.insertOrder(row), "write");

pg("the Postgres store (real database, svc_orders_app; needs ORDERS_TEST_DATABASE_URL)", () => {
  it("stores a draft as its customer and reads every field back", async () => {
    const s = store();
    const row = order({
      overCap: {
        quoteId: uuidv7(),
        quoteCents: 1_899,
        extraCents: 600,
        extraSummaryHash: "b".repeat(64),
        extraPlan: { walletCents: 600, linkCents: 0 },
        replyBy: at("2026-12-03T12:30:00.000Z"),
        payBy: at("2026-12-03T12:40:00.000Z"),
      },
      settlements: [{ key: "k1", kind: "release", holdId: uuidv7(), amountCents: 100 }],
      eraseAfter: at("2027-04-01T00:00:00.000Z"),
      // Step 6 (D-156): a PIN plan's card and the points the PIN approved.
      paymentPlan: { walletCents: 4_317, linkCents: 0 },
      savedCard: { cardId: uuidv7(), brand: "American Express", last4: "0005" },
      pointsUsed: 3,
    });
    expect(await insert(s, user(row.userId), row)).toBe(true);
    expect(await s.tx(user(row.userId), (tx) => tx.order(row.id))).toEqual(row);
    expect(await s.tx(SYSTEM, (tx) => tx.orderByRef(row.ref))).toEqual(row);
  });

  it("keeps a customer, another vendor and no one out (RLS)", async () => {
    const s = store();
    const row = order();
    await insert(s, SYSTEM, row);
    expect(await s.tx(user(uuidv7()), (tx) => tx.order(row.id))).toBeUndefined();
    expect(await s.tx(vendor(uuidv7()), (tx) => tx.order(row.id))).toBeUndefined();
    expect(await s.tx(vendor(row.vendorId, "paused"), (tx) => tx.order(row.id))).toEqual(row);
    expect(await s.tx({ kind: "staff", staffRole: "support" }, (tx) => tx.order(row.id))).toEqual(
      row,
    );
    await expect(insert(s, user(uuidv7()), order())).rejects.toMatchObject({ code: "42501" });
  });

  it("a paused vendor reads but cannot change its order", async () => {
    const s = store();
    const row = order({ status: "CONFIRMED" });
    await insert(s, SYSTEM, row);
    await expect(
      s.tx(
        vendor(row.vendorId, "paused"),
        (tx) => tx.saveOrder({ ...row, status: "ACCEPTED" }),
        "write",
      ),
    ).rejects.toThrow();
    await s.tx(vendor(row.vendorId), (tx) => tx.saveOrder({ ...row, status: "ACCEPTED" }), "write");
    expect((await s.tx(SYSTEM, (tx) => tx.order(row.id)))?.status).toBe("ACCEPTED");
  });

  it("answers false for a ref another customer holds (unseen under RLS), and the work goes on", async () => {
    const s = store();
    const first = order();
    await insert(s, user(first.userId), first);
    const second = order({ ref: first.ref });
    const outcome = await s.tx(
      user(second.userId),
      async (tx) => {
        const taken = await tx.insertOrder(second);
        second.ref = ref();
        return { taken, retried: await tx.insertOrder(second) };
      },
      "write",
    );
    expect(outcome).toEqual({ taken: false, retried: true });
    expect((await s.tx(SYSTEM, (tx) => tx.order(second.id)))?.ref).toBe(second.ref);
  });

  it("refuses a second draft with the same key", async () => {
    const s = store();
    const first = order();
    await insert(s, SYSTEM, first);
    await expect(
      insert(s, SYSTEM, order({ idempotencyKey: first.idempotencyKey })),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("saves every mutable field, and lines that shrink, grow and change", async () => {
    const s = store();
    const row = order();
    await insert(s, SYSTEM, row);
    const [palm] = row.lines;
    if (palm === undefined) throw new Error("no line");
    const changed: OrderRow = {
      ...row,
      status: "SUMMARY_SHOWN",
      fulfilment: "pickup",
      lines: [{ ...palm, qty: 3, status: "substituted", proposedSubstituteId: uuidv7() }],
      totals: {
        itemsSubtotalCents: 2_697,
        itemsTaxCents: 0,
        feesTaxCents: 30,
        taxCents: 30,
        deliveryFeeCents: 0,
        serviceFeeCents: 250,
        totalCents: 2_977,
      },
      deliveryFeeTaxCents: 0,
      paymentPlan: { walletCents: 2_977, linkCents: 0 },
      savedCard: { cardId: uuidv7(), brand: "Visa", last4: "4242" },
      pointsUsed: 2,
      addressId: undefined,
      dropoff: undefined,
      quoteId: undefined,
      quoteFeeCents: undefined,
      quoteExpiresAt: undefined,
      etaAt: undefined,
      holdId: uuidv7(),
      paidByLink: true,
      acceptDeadline: at("2026-12-03T12:20:00.000Z"),
      settlements: [
        {
          key: "cap",
          kind: "capture",
          splits: { vendorCents: 1, platformCents: 2 } as never,
          done: true,
        },
      ],
      updatedAt: at("2026-12-03T12:05:00.000Z"),
    };
    await s.tx(SYSTEM, (tx) => tx.saveOrder(changed), "write");
    expect(await s.tx(SYSTEM, (tx) => tx.order(row.id))).toEqual(changed);
    const grown = {
      ...changed,
      lines: [...changed.lines, ...row.lines.slice(1), { ...palm, id: uuidv7() }],
    };
    await s.tx(SYSTEM, (tx) => tx.saveOrder(grown), "write");
    expect((await s.tx(SYSTEM, (tx) => tx.order(row.id)))?.lines).toEqual(grown.lines);
  });

  it("keeps lines that change places: [A, B] saved as [B, A], then as [B]", async () => {
    const s = store();
    const row = order();
    await insert(s, SYSTEM, row);
    const [a, b] = row.lines;
    if (a === undefined || b === undefined) throw new Error("two lines");
    await s.tx(SYSTEM, (tx) => tx.saveOrder({ ...row, lines: [b, a] }), "write");
    expect((await s.tx(SYSTEM, (tx) => tx.order(row.id)))?.lines).toEqual([b, a]);
    await s.tx(SYSTEM, (tx) => tx.saveOrder({ ...row, lines: [b] }), "write");
    expect((await s.tx(SYSTEM, (tx) => tx.order(row.id)))?.lines).toEqual([b]);
  });

  it("takes a vendor's commission up to the contract's 100% (Bps)", async () => {
    const s = store();
    const row = order({ commissionBps: 3_500 });
    expect(await insert(s, SYSTEM, row)).toBe(true);
  });

  it("a transaction that throws leaves nothing behind; a read transaction writes nothing", async () => {
    const s = store();
    const row = order();
    await expect(
      s.tx(
        SYSTEM,
        async (tx) => {
          await tx.insertOrder(row);
          throw new Error("later step failed");
        },
        "write",
      ),
    ).rejects.toThrow("later step failed");
    expect(await s.tx(SYSTEM, (tx) => tx.order(row.id))).toBeUndefined();
    await expect(s.tx(SYSTEM, (tx) => tx.insertOrder(row))).rejects.toMatchObject({
      code: "25006",
    });
  });

  it("the row lock makes two changes to one order take turns (first wins, §17)", async () => {
    const s = store();
    const row = order({ status: "CONFIRMED" });
    await insert(s, SYSTEM, row);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const first = s.tx(
      SYSTEM,
      async (tx) => {
        const o = await tx.order(row.id, true);
        locked();
        await held;
        if (o?.status === "CONFIRMED") await tx.saveOrder({ ...row, status: "ACCEPTED" });
        return o?.status;
      },
      "write",
    );
    await isLocked;
    const second = s.tx(
      SYSTEM,
      async (tx) => {
        const o = await tx.order(row.id, true);
        if (o?.status === "CONFIRMED") await tx.saveOrder({ ...row, status: "DECLINED" });
        return o?.status;
      },
      "write",
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    expect(await first).toBe("CONFIRMED");
    expect(await second).toBe("ACCEPTED");
    expect((await s.tx(SYSTEM, (tx) => tx.order(row.id)))?.status).toBe("ACCEPTED");
  });

  it("lists a vendor's orders newest first, by location, status and date, a page at a time", async () => {
    const s = store();
    const vendorId = uuidv7();
    const locationId = uuidv7();
    const rows = [0, 1, 2].map((i) =>
      order({
        vendorId,
        locationId,
        status: i === 2 ? "ACCEPTED" : "CONFIRMED",
        id: uuidv7(Date.parse(`2026-12-03T12:0${i}:00.000Z`)),
        createdAt: at(`2026-12-03T12:0${i}:00.000Z`),
      }),
    );
    const elsewhere = order({ vendorId });
    for (const r of [...rows, elsewhere]) await insert(s, SYSTEM, r);
    const v = vendor(vendorId);
    const page = await s.tx(v, (tx) =>
      tx.vendorOrders({ vendorId, locationIds: [locationId], limit: 2 }),
    );
    expect(page.map((o) => o.id)).toEqual([rows[2]?.id, rows[1]?.id]);
    const next = await s.tx(v, (tx) =>
      tx.vendorOrders({ vendorId, locationIds: [locationId], limit: 2, after: page[1]?.id }),
    );
    expect(next.map((o) => o.id)).toEqual([rows[0]?.id]);
    const filtered = await s.tx(v, (tx) =>
      tx.vendorOrders({
        vendorId,
        statuses: ["CONFIRMED"],
        from: at("2026-12-03T12:01:00.000Z"),
        to: at("2026-12-03T12:02:00.000Z"),
        limit: 50,
      }),
    );
    expect(filtered.map((o) => o.id)).toEqual([rows[1]?.id]);
    expect(await s.tx(vendor(uuidv7()), (tx) => tx.vendorOrders({ vendorId, limit: 50 }))).toEqual(
      [],
    );
  });

  it("finds open orders and orders with a step not done, by id; a user's orders; due erasures", async () => {
    const s = store();
    const userId = uuidv7();
    const open = order({ userId, status: "READY" });
    const closedPending = order({
      userId,
      status: "CANCELLED",
      settlements: [
        { key: "r", kind: "refund", amountCents: 5, reasonKind: "customer_cancelled", reason: "x" },
      ],
    });
    const closedDone = order({
      userId,
      status: "COMPLETED",
      settlements: [{ key: "c", kind: "compensate", amountCents: 5, done: true }],
      eraseAfter: at("2026-01-01T00:00:00.000Z"),
    });
    for (const r of [open, closedPending, closedDone]) await insert(s, SYSTEM, r);
    const before = uuidv7(Date.parse("2000-01-01T00:00:00.000Z"));
    const ids: string[] = [];
    let after: string | undefined = before;
    for (;;) {
      const page = await s.tx(SYSTEM, (tx) => tx.openOrders(500, after));
      ids.push(...page.map((o) => o.id));
      if (page.length < 500) break;
      after = page.at(-1)?.id;
    }
    expect(ids).toContain(open.id);
    expect(ids).toContain(closedPending.id);
    expect(ids).not.toContain(closedDone.id);
    expect([...ids].sort()).toEqual(ids);
    expect((await s.tx(SYSTEM, (tx) => tx.userOrders(userId))).map((o) => o.id).sort()).toEqual(
      [open.id, closedPending.id, closedDone.id].sort(),
    );
    const due = await s.tx(SYSTEM, (tx) => tx.ordersToErase(at("2026-06-01T00:00:00.000Z"), 1000));
    expect(due.map((o) => o.id)).toContain(closedDone.id);
    expect(due.map((o) => o.id)).not.toContain(open.id);
  });

  it("records status events oldest first; a customer or vendor only as itself", async () => {
    const s = store();
    const row = order();
    await insert(s, SYSTEM, row);
    const event = (actorKind: "user" | "vendor" | "system", extra = {}) => ({
      refType: "order" as const,
      refId: row.id,
      from: "DRAFT",
      to: "SUMMARY_SHOWN",
      actorKind,
      at: at("2026-12-03T12:01:00.000Z"),
      ...extra,
    });
    await s.tx(user(row.userId), (tx) => tx.addStatusEvent(event("user")), "write");
    const staffId = uuidv7();
    await s.tx(
      vendor(row.vendorId),
      (tx) => tx.addStatusEvent(event("vendor", { staffId, via: "sms", reason: "late" })),
      "write",
    );
    await expect(
      s.tx(user(row.userId), (tx) => tx.addStatusEvent(event("system")), "write"),
    ).rejects.toMatchObject({ code: "42501" });
    const events = await s.tx(user(row.userId), (tx) => tx.statusEvents("order", row.id));
    expect(events).toEqual([
      { ...event("user"), staffId: undefined, via: undefined, reason: undefined },
      { ...event("vendor", { staffId, via: "sms", reason: "late" }) },
    ]);
  });

  it("keeps keyed answers as system only, refuses a reused key, and deletes old ones", async () => {
    const s = store();
    const key = `k-${uuidv7()}`;
    const answer = {
      requestHash: "c".repeat(64),
      response: { ok: true },
      createdAt: at("2001-01-01T00:00:00.000Z"),
    };
    await s.tx(
      SYSTEM,
      async (tx) => {
        await tx.lockKey("createDraft", key);
        await tx.putKeyed("createDraft", key, answer);
      },
      "write",
    );
    expect(await s.tx(SYSTEM, (tx) => tx.keyed("createDraft", key))).toEqual(answer);
    // The table is system only; the store reads it as system inside any actor's transaction (so an
    // answer commits with the change) and sets the actor back after.
    const raw = await withActor(
      urlConnect(URL ?? ""),
      user(uuidv7()),
      async (db) => (await db.query(KEYED_SQL, ["createDraft", key])).rows,
    );
    expect(raw).toEqual([]);
    const other = order();
    await insert(s, SYSTEM, other);
    const seen = await s.tx(user(uuidv7()), async (tx) => ({
      answer: await tx.keyed("createDraft", key),
      order: await tx.order(other.id),
    }));
    expect(seen).toEqual({ answer, order: undefined });
    await expect(
      s.tx(SYSTEM, (tx) => tx.putKeyed("createDraft", key, answer), "write"),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    const deleted = await s.tx(
      SYSTEM,
      (tx) => tx.deleteKeyedBefore(at("2001-01-02T00:00:00.000Z"), 1000),
      "write",
    );
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(await s.tx(SYSTEM, (tx) => tx.keyed("createDraft", key))).toBeUndefined();
  });

  it("D-164: deletes the confirm methods' answers stored with a link, old enough, at most the limit; nothing else", async () => {
    const s = store();
    const put = (method: string, label: string, response: object, createdAt: string) => {
      const key = `${label}-${uuidv7()}`;
      return {
        method,
        key,
        row: { requestHash: "d".repeat(64), response, createdAt: at(createdAt) },
      };
    };
    const old = "2001-01-01T00:00:00.000Z";
    const answer = { status: "AWAITING_PAYMENT" };
    const gone = [
      put(
        "requestConfirmation",
        "pin",
        { ...answer, pinLinkUrl: "https://old.example.test/l/a" },
        old,
      ),
      put(
        "requestBookingConfirmation",
        "pay",
        { ...answer, payLinkUrl: "https://old.example.test/l/b" },
        old,
      ),
      put(
        "requestExtraConfirmation",
        "extra",
        { ...answer, pinLinkUrl: "https://old.example.test/l/c" },
        old,
      ),
    ];
    const kept = [
      put("requestConfirmation", "no-link", answer, old),
      put("createDraft", "other", { pinLinkUrl: "not a link answer" }, old),
      put(
        "requestConfirmation",
        "young",
        { ...answer, pinLinkUrl: "https://old.example.test/l/d" },
        "2001-01-03T00:00:00.000Z",
      ),
    ];
    await s.tx(
      SYSTEM,
      async (tx) => {
        for (const { method, key, row } of [...gone, ...kept]) await tx.putKeyed(method, key, row);
      },
      "write",
    );
    const purge = (limit: number) =>
      s.tx(
        SYSTEM,
        (tx) => tx.deleteLinkAnswersBefore(at("2001-01-02T00:00:00.000Z"), limit),
        "write",
      );
    expect(await purge(2)).toBe(2);
    expect(await purge(1000)).toBe(1);
    expect(await purge(1000)).toBe(0);
    const left = async (rows: typeof gone) =>
      s.tx(SYSTEM, async (tx) => {
        const out: boolean[] = [];
        for (const { method, key } of rows) out.push((await tx.keyed(method, key)) !== undefined);
        return out;
      });
    expect(await left(gone)).toEqual([false, false, false]);
    expect(await left(kept)).toEqual([true, true, true]);
  });

  it("a key statement that fails and is caught leaves the transaction as the real actor", async () => {
    const s = store();
    const mine = order();
    const theirs = order();
    await insert(s, SYSTEM, mine);
    await insert(s, SYSTEM, theirs);
    const key = `k-${uuidv7()}`;
    const answer = { requestHash: "e".repeat(64), response: { ok: true }, createdAt: new Date() };
    await s.tx(SYSTEM, (tx) => tx.putKeyed("createDraft", key, answer), "write");
    const seen = await s.tx(
      user(mine.userId),
      async (tx) => {
        // The same key again: a unique violation under system, caught by the caller.
        const refused = await tx.putKeyed("createDraft", key, answer).then(
          () => "stored",
          (error: unknown) => (error as { code?: string }).code,
        );
        return {
          refused,
          mine: (await tx.order(mine.id))?.id,
          theirs: await tx.order(theirs.id),
          key: await tx.keyed("createDraft", key),
        };
      },
      "write",
    );
    expect(seen).toEqual({
      refused: "IDEMPOTENCY_KEY_REUSED",
      mine: mine.id,
      theirs: undefined,
      key: answer,
    });
  });

  it("writes events to the outbox and records handled event ids once", async () => {
    const s = store();
    const id = uuidv7();
    const userId = uuidv7();
    await s.tx(
      user(userId),
      (tx) =>
        tx.writeEvent({
          id,
          type: "order.draft_created",
          version: 1,
          occurredAt: "2026-12-03T12:00:00.000Z",
          correlationId: uuidv7(),
          idempotencyKey: "x",
          actor: { kind: "user", id: userId },
          data: {},
        } as never),
      "write",
    );
    const eventId = uuidv7();
    expect(await s.tx(SYSTEM, (tx) => tx.isRecorded(eventId))).toBe(false);
    expect(await s.tx(SYSTEM, (tx) => tx.recordEvent(eventId), "write")).toBe(true);
    expect(await s.tx(SYSTEM, (tx) => tx.recordEvent(eventId), "write")).toBe(false);
    expect(await s.tx(SYSTEM, (tx) => tx.isRecorded(eventId))).toBe(true);
  });
});
