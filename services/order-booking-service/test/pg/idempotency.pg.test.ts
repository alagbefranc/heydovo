import { authSecurityEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import {
  APPROVAL,
  draft,
  key,
  meta,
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
