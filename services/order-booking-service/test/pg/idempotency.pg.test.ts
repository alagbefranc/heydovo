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
  refusal,
  staff,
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
      expect(await t.h.requestConfirmation(input, meta())).toEqual(answer);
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
});
