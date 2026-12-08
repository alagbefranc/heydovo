import { createHash, randomUUID } from "node:crypto";

import { authSecurityEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { LEASE_RELEASE_SQL, urlConnect, withActor } from "../../src/db";
import { LEASE_MS } from "../../src/lease";
import { uuidv7 } from "../../src/lib/ids";
import {
  APPROVAL,
  draft,
  key,
  meta,
  must,
  PALM,
  pinVerified,
  preparing,
  refusal,
  staff,
  STAFF_B,
  USER,
  VENDOR,
} from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * Golden rule 9 across a crash: the answer to a keyed write and a handled event's id commit in the
 * same transaction as the change. The process dies at the commit of the work's transaction, before
 * it reaches the database or after; the retry (same key, same input) or the redelivery answers what
 * the first would have, and nothing is done twice. Real database; the services it calls are
 * test/helpers.ts stand-ins (see the flows file for which are real Workers).
 */
const pg = describe.skipIf(URL === undefined);

pg("a crash between the work and its record (real database)", () => {
  for (const when of ["before", "after"] as const) {
    it(`createDraft: the retry answers the same draft, one order (dies ${when} commit)`, async () => {
      const t = pgSetup(when);
      const input = {
        userId: USER,
        vendorId: VENDOR,
        items: [{ productId: PALM, qty: 2 }],
        fulfilment: "pickup" as const,
        idempotencyKey: key("draft"),
      };
      t.crash.arm();
      expect((await refusal(t.h.createDraft(input, meta()))).code).toBe("UNAVAILABLE");
      const answer = (await t.h.createDraft(input, meta())) as { draftId: string };
      expect(await t.h.createDraft(input, meta())).toEqual(answer);
      const rows = await t.sql<{ n: string }>(
        "select count(*) as n from orders.orders where idempotency_key = $1",
        [input.idempotencyKey],
      );
      expect(rows[0]?.n).toBe("1");
      expect(await t.statuses(answer.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN"]);
      expect(await t.outbox(answer.draftId, "order.draft_created")).toHaveLength(1);
    });

    it(`requestConfirmation: the retry gets the PIN link, one move (dies ${when} commit)`, async () => {
      const t = pgSetup(when);
      const d = await draft(t, { fulfilment: "pickup" });
      const input = { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") };
      t.crash.arm();
      expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
      const answer = (await t.h.requestConfirmation(input, meta())) as Record<string, unknown>;
      expect(answer["status"]).toBe("AWAITING_PAYMENT");
      expect(typeof answer["pinLinkUrl"]).toBe("string");
      // D-164: the answer is kept without its link; a repeat mints it again (the stand-in auth
      // answers its first link again for the same key; the real re-key is the flows' test).
      expect(await t.h.requestConfirmation(input, meta())).toEqual(answer);
      const kept = await t.sql<{ response: unknown }>(
        "select response from orders.idempotency where method = 'requestConfirmation' and idempotency_key = $1",
        [input.idempotencyKey],
      );
      expect(kept.map((r) => r.response)).toEqual([
        {
          status: "AWAITING_PAYMENT",
          paymentPlan: answer["paymentPlan"],
          expiresAt: answer["expiresAt"],
        },
      ]);
      expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
      expect(await t.outbox(d.draftId, "order.awaiting_payment")).toHaveLength(1);
      // The PIN link is asked for with one key, however often: the auth service answers it once.
      const keys = new Set(
        t.calls(t.fakes.auth, "createSecureLink").map((c) => c["idempotencyKey"]),
      );
      expect(keys.size).toBe(1);
    });

    it(`accept by a vendor: the retry answers PREPARING, one acceptance (dies ${when} commit)`, async () => {
      const t = pgSetup(when);
      const d = await draft(t, { fulfilment: "pickup" });
      await t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
        meta(),
      );
      await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
      const input = { ref: d.ref, actor: staff(), idempotencyKey: key("accept") };
      t.crash.arm();
      expect((await refusal(t.h.accept(input, meta()))).code).toBe("UNAVAILABLE");
      const answer = await t.h.accept(input, meta());
      expect(answer).toEqual({ ref: d.ref, status: "PREPARING" });
      expect(await t.h.accept(input, meta())).toEqual(answer);
      expect((await t.statuses(d.draftId)).filter((s) => s === "ACCEPTED")).toHaveLength(1);
      expect(await t.outbox(d.draftId, "order.accepted")).toHaveLength(1);
    });

    it(`user.closed: the redelivery answers the erasure once (dies ${when} commit)`, async () => {
      const t = pgSetup(when);
      const userId = uuidv7();
      await t.h.createDraft(
        {
          userId,
          vendorId: VENDOR,
          items: [{ productId: PALM, qty: 1 }],
          fulfilment: "pickup",
          idempotencyKey: key("draft"),
        },
        meta(),
      );
      const e = buildEnvelope(
        userServiceEvents["user.closed"],
        {
          data: {
            userId,
            mode: "delete",
            closedAt: new Date(t.now()).toISOString(),
            erasureDueAt: new Date(t.now() + 30 * 86_400_000).toISOString(),
          },
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: key("evt"),
        },
        t.now,
      );
      const deliver = () => t.h.handleEvent(JSON.parse(JSON.stringify(e)));
      t.crash.arm();
      await expect(deliver()).rejects.toThrow();
      expect(await deliver()).toBe(when === "after" ? "duplicate" : "processed");
      expect(await deliver()).toBe("duplicate");
      const answers = await t.sql(
        `select 1 from orders.outbox where type = 'privacy.erasure_completed'
         and envelope->'data'->>'userId' = $1`,
        [userId],
      );
      expect(answers).toHaveLength(1);
    });

    it(`pin.verified: the redelivery confirms once (dies ${when} commit)`, async () => {
      const t = pgSetup(when);
      const d = await draft(t, { fulfilment: "pickup" });
      await t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
        meta(),
      );
      const e = buildEnvelope(
        authSecurityEvents["pin.verified"],
        {
          data: {
            userId: USER,
            linkId: uuidv7(),
            approvalId: APPROVAL,
            refType: "order",
            refId: d.draftId,
            amountCents: d.totals.totalCents,
            summaryHash: d.summaryHash,
          },
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: key("evt"),
        },
        t.now,
      );
      const deliver = () => t.h.handleEvent(JSON.parse(JSON.stringify(e)));
      t.crash.arm();
      await expect(deliver()).rejects.toThrow();
      // Committed with the change, the id makes the redelivery a duplicate; rolled back, it is new.
      expect(await deliver()).toBe(when === "after" ? "duplicate" : "processed");
      expect(await deliver()).toBe("duplicate");
      // The card hold is asked for with one key, however often: the wallet makes it once.
      const holds = new Set(t.calls(t.fakes.wallet, "hold").map((c) => c["idempotencyKey"]));
      expect(holds.size).toBe(1);
      expect((await t.row(d.draftId)).status).toBe("CONFIRMED");
      expect((await t.statuses(d.draftId)).filter((s) => s === "CONFIRMED")).toHaveLength(1);
      expect(await t.outbox(d.draftId, "order.confirmed")).toHaveLength(1);
    });
  }

  it("two calls with one key at once: one acceptance, both answered the same", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
      meta(),
    );
    await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
    const input = { ref: d.ref, actor: staff(), idempotencyKey: key("accept") };
    const both = await Promise.all([t.h.accept(input, meta()), t.h.accept(input, meta())]);
    expect(both).toEqual([
      { ref: d.ref, status: "PREPARING" },
      { ref: d.ref, status: "PREPARING" },
    ]);
    expect((await t.statuses(d.draftId)).filter((s) => s === "ACCEPTED")).toHaveLength(1);
  });

  it("D-164: two YESes with one key at once: one move; the other UNAVAILABLE, never a stored answer; a retry gets the link", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") };
    const both = await Promise.allSettled([
      t.h.requestConfirmation(input, meta()),
      t.h.requestConfirmation(input, meta()),
    ]);
    const answered = both.filter((r) => r.status === "fulfilled");
    const refused = both.filter((r) => r.status === "rejected");
    expect(answered).toHaveLength(1);
    expect(refused.map((r) => (r.reason as { code?: string }).code)).toEqual(["UNAVAILABLE"]);
    const answer = (answered[0] as PromiseFulfilledResult<Record<string, unknown>>).value;
    expect(typeof answer["pinLinkUrl"]).toBe("string");
    // D-164 amended: the other never minted (the lease, or the key found answered under it).
    expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(1);
    expect(await t.h.requestConfirmation(input, meta())).toEqual(answer);
    expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
    expect(await t.outbox(d.draftId, "order.awaiting_payment")).toHaveLength(1);
  });

  it("a wrong pickup code under its key: the same code again counts once, another code counts", async () => {
    const t = pgSetup();
    const d = await preparing(t, { fulfilment: "pickup" });
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
    const [ready] = await t.outbox(d.draftId, "order.ready");
    const code = String((ready?.data as { pickupCode?: string }).pickupCode);
    const tries = async () => (await t.row(d.draftId)).pickupCodeTries;
    const attempt = (pickupCode: string, idempotencyKey: string) =>
      t.h.verifyPickupCode(
        { ref: d.ref, pickupCode, actor: staff(STAFF_B, "sms"), idempotencyKey },
        meta(),
      );
    const k = key("code");
    expect((await refusal(attempt("ZZZZZ9", k))).code).toBe("PICKUP_CODE_INCORRECT");
    // The same request again (a lost reply): the same refusal, not a second try.
    expect((await refusal(attempt("ZZZZZ9", k))).code).toBe("PICKUP_CODE_INCORRECT");
    expect(await tries()).toBe(1);
    // Under the same key another wrong code is a new attempt; so is a new request.
    expect((await refusal(attempt("YYYYY8", k))).code).toBe("PICKUP_CODE_INCORRECT");
    expect(await tries()).toBe(2);
    expect((await refusal(attempt("ZZZZZ9", key("code")))).code).toBe("PICKUP_CODE_INCORRECT");
    expect(await tries()).toBe(3);
    // Nothing kept under the key carries a typed code, the right one included (only a keyed hash).
    const kept = await t.sql<Record<string, unknown>>(
      "select idempotency_key, request_hash, response from orders.idempotency where idempotency_key like $1",
      [`${k}%`],
    );
    expect(kept.length).toBeGreaterThan(0);
    // A typo, then the right code under the same key: handed over.
    expect(await attempt(code, k)).toEqual({ ref: d.ref, status: "COMPLETED" });
    const all = JSON.stringify(
      await t.sql("select idempotency_key, request_hash, response from orders.idempotency", []),
    );
    for (const typed of ["ZZZZZ9", "YYYYY8", code]) expect(all).not.toContain(typed);
  });

  it("one key and wrong code on two orders count on each (a miss is bound to its order)", async () => {
    const t = pgSetup();
    const orders = [
      await preparing(t, { fulfilment: "pickup" }),
      await preparing(t, { fulfilment: "pickup" }),
    ];
    const k = key("code");
    for (const d of orders) {
      await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
      const out = await refusal(
        t.h.verifyPickupCode(
          { ref: d.ref, pickupCode: "ZZZZZ9", actor: staff(STAFF_B, "sms"), idempotencyKey: k },
          meta(),
        ),
      );
      expect(out.code).toBe("PICKUP_CODE_INCORRECT");
      expect((await t.row(d.draftId)).pickupCodeTries).toBe(1);
    }
  });
});

/**
 * D-164, amended 2026-12-07 (the owner: "Fix it now"): the mint lease on the real store, as
 * svc_orders_app. Its statements (src/db.ts LEASE_*) also run verbatim in pgTAP 29.
 */
pg("the mint lease on a link (real database)", () => {
  const SYSTEM = { kind: "system" } as const;
  const hashOf = (holder: string) => createHash("sha256").update(holder).digest("hex");
  const rowsOf = (t: PgT, key: string) =>
    t.sql<{
      method: string;
      request_hash: string;
      response: { until: string };
      ahead_ms: number;
    }>(
      `select method, request_hash, response,
         extract(epoch from ((response ->> 'until')::timestamptz - statement_timestamp())) * 1000
           as ahead_ms
       from orders.idempotency where idempotency_key = $1`,
      [key],
    );
  /** A crashed holder's lease, its until already past on the database's clock (a write, as system). */
  const plantExpired = (key: string, holderHash: string) =>
    withActor(
      urlConnect(must(URL)),
      SYSTEM,
      (db) =>
        db.query(
          `insert into orders.idempotency (method, idempotency_key, request_hash, response, created_at)
           values ('mintLease', $1, $2,
             jsonb_build_object('until', statement_timestamp() - interval '1 second'),
             statement_timestamp())`,
          [key, holderHash],
        ),
      "write",
    );
  const take = (t: PgT, key: string, holderHash: string) =>
    t.store.tx(SYSTEM, (tx) => tx.takeLease("mintLease", key, holderHash, LEASE_MS), "write");
  const release = (t: PgT, key: string, holderHash: string) =>
    t.store.tx(SYSTEM, (tx) => tx.releaseLease("mintLease", key, holderHash), "write");

  it("five takings at once: exactly one wins; its until is the database's clock plus LEASE_MS, its holder only hashed; refused while live; a crashed holder's taken over; let go only by its holder", async () => {
    const t = pgSetup();
    const k = `${uuidv7()}:order:${"c".repeat(64)}`;
    const holders = [1, 2, 3, 4, 5].map(() => hashOf(randomUUID()));
    const taken = await Promise.all(holders.map((h) => take(t, k, h)));
    expect(taken.filter(Boolean)).toHaveLength(1);
    const winner = must(holders[taken.indexOf(true)]);
    const [row, ...more] = await rowsOf(t, k);
    expect(more).toHaveLength(0);
    expect(row?.method).toBe("mintLease");
    expect(row?.request_hash).toBe(winner);
    expect(Object.keys(row?.response ?? {})).toEqual(["until"]);
    // Taken a moment ago on the database's own clock.
    expect(Number(row?.ahead_ms)).toBeGreaterThan(LEASE_MS - 30_000);
    expect(Number(row?.ahead_ms)).toBeLessThanOrEqual(LEASE_MS);

    const late = hashOf(randomUUID());
    expect(await take(t, k, late)).toBe(false);
    expect(await release(t, k, late)).toBe(false);
    expect((await rowsOf(t, k)).map((r) => r.request_hash)).toEqual([winner]);
    expect(await release(t, k, winner)).toBe(true);
    expect(await rowsOf(t, k)).toEqual([]);

    // A crashed holder's lease, past its until: taken over; the old holder lets nothing go.
    const crashed = hashOf(randomUUID());
    await plantExpired(k, crashed);
    expect(await take(t, k, late)).toBe(true);
    expect(await release(t, k, crashed)).toBe(false);
    expect((await rowsOf(t, k)).map((r) => r.request_hash)).toEqual([late]);
    expect(await release(t, k, late)).toBe(true);
  });

  it("only system takes or lets go of a lease (a customer's transaction sees and deletes none)", async () => {
    const t = pgSetup();
    const k = `${uuidv7()}:order:${"d".repeat(64)}`;
    const mine = hashOf(randomUUID());
    expect(await take(t, k, mine)).toBe(true);
    const customer = { kind: "user", userId: USER } as const;
    // The store runs the key table's statements as system even inside a customer's transaction
    // (D-127), so read the rows here directly as the customer.
    const seen = await withActor(
      urlConnect(must(URL)),
      customer,
      async (db) => {
        const read = await db.query("select 1 from orders.idempotency where idempotency_key = $1", [
          k,
        ]);
        const gone = await db.query(LEASE_RELEASE_SQL, ["mintLease", k, mine]);
        return { read: read.rows.length, gone: gone.rows.length };
      },
      "write",
    );
    expect(seen).toEqual({ read: 0, gone: 0 });
    expect(await rowsOf(t, k)).toHaveLength(1);
  });

  /** Holds the next PIN link mint in flight until `open()`; counts the mints asked from now on. */
  function holdNextPinMint(t: PgT) {
    const stub = t.fakes.auth.stub;
    const original = must(stub["createSecureLink"]);
    let asked = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => {
      reached = resolve;
    });
    stub["createSecureLink"] = async (input, m) => {
      asked += 1;
      if (asked === 1) {
        reached();
        await gate;
      }
      return original(input, m);
    };
    return {
      inFlight,
      open: () => {
        open();
      },
      asked: () => asked,
    };
  }

  it("two repeats of an answered YES at once: one re-mints, the other mints nothing and answers UNAVAILABLE; let go after", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") };
    const answer = await t.h.requestConfirmation(input, meta());
    const mint = holdNextPinMint(t);
    const again = t.h.requestConfirmation(input, meta());
    try {
      await mint.inFlight;
      expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
      expect(mint.asked()).toBe(1);
    } finally {
      mint.open();
    }
    expect(await again).toEqual(answer);
    expect(await rowsOf(t, `${d.draftId}:order:${d.summaryHash}`)).toEqual([]);
    expect(await t.h.requestConfirmation(input, meta())).toEqual(answer);
    expect(mint.asked()).toBe(2);
    expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
  });

  it("two first YESes for one summary under different confirm keys at once (two doors): one PIN link asked, one move; the other UNAVAILABLE, then INVALID_TRANSITION", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    const yes = (idempotencyKey: string) => ({
      draftId: d.draftId,
      summaryHash: d.summaryHash,
      idempotencyKey,
    });
    const both = await Promise.allSettled([
      t.h.requestConfirmation(yes(key("agent")), meta()),
      t.h.requestConfirmation(yes(key("muse")), meta()),
    ]);
    const answered = both.filter((r) => r.status === "fulfilled");
    const refused = both.flatMap((r) =>
      r.status === "rejected" ? [r.reason as { code?: string }] : [],
    );
    expect(answered).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(["UNAVAILABLE", "INVALID_TRANSITION"]).toContain(refused[0]?.code);
    expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(1);
    expect((await refusal(t.h.requestConfirmation(yes(key("late")), meta()))).code).toBe(
      "INVALID_TRANSITION",
    );
    expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
  });
});
