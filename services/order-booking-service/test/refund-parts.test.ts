import { deliveryServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { draft, key, meta, MINUTE, must, PALM, PLANTAIN, setup, staff, USER } from "./helpers";
import type { T } from "./helpers";

/**
 * D-223, this service's side: a refund for one part of an order says which part, so a second,
 * different refund moves its own money at the wallet. What it says is decided with the step and
 * saved with it: a step saved before is sent as it was saved, under its own key.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";

const paid = (t: T, orderId: string, amountCents: number) =>
  t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "order",
    refId: orderId,
    amountCents,
    method: "link",
  });

/** Accepted, paid by a payment link: what it gives back is a refund, not a smaller hold. */
async function preparingByLink(t: T) {
  t.control.card = undefined;
  const d = await draft(t);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
    meta(),
  );
  await paid(t, d.draftId, d.totals.totalCents);
  await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  return d;
}

const unavailable = (ref: string, productId: string) => ({
  ref,
  productId,
  substituteProductId: null,
  actor: staff(),
  idempotencyKey: key("missing"),
});

const refunds = (t: T) => t.calls(t.fakes.wallet, "refund");
const line = (t: T, orderId: string, productId: string) =>
  must(t.order(orderId).lines.find((l) => l.productId === productId)).id;

/** The wallet is down for one call: `UNAVAILABLE` to the call and to its one retry. */
const walletDown = (t: T, method: "refund" | "release") => {
  t.fakes.wallet.failNext(method, { code: "UNAVAILABLE" });
  t.fakes.wallet.failNext(method, { code: "UNAVAILABLE" });
};

/** At READY with an over-cap choice open for an extra of 200, agreed by payment link. */
async function agreedExtra(t: T) {
  t.control.quotes = [800, 1500, 1500];
  const d = await preparingByLink(t);
  await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  const asked = must(t.events("delivery.over_cap")[0]).data as { extraSummaryHash: string };
  await t.h.requestExtraConfirmation(
    {
      orderId: d.draftId,
      userId: USER,
      summaryHash: asked.extraSummaryHash,
      idempotencyKey: key(),
    },
    meta(),
  );
  return d;
}

describe("two unavailable items on one paid order (D-223)", () => {
  it("each refund names its own item, under its own key", async () => {
    const t = setup();
    const d = await preparingByLink(t);
    const palm = line(t, d.draftId, PALM);
    const plantain = line(t, d.draftId, PLANTAIN);
    await t.h.proposeSubstitution(unavailable(d.ref, PALM), meta());
    await t.h.proposeSubstitution(unavailable(d.ref, PLANTAIN), meta());
    expect(refunds(t)).toEqual([
      {
        refType: "order",
        refId: d.draftId,
        amountCents: 1798,
        reasonKind: "substitution_refused",
        reason: "item unavailable",
        itemId: palm,
        idempotencyKey: `${d.draftId}:item:${palm}`,
      },
      {
        refType: "order",
        refId: d.draftId,
        amountCents: 223,
        reasonKind: "substitution_refused",
        reason: "item unavailable",
        itemId: plantain,
        idempotencyKey: `${d.draftId}:item:${plantain}`,
      },
    ]);
  });

  it("the store's repeat of either changes nothing; a lost answer is asked again with the same body and key", async () => {
    const t = setup();
    const d = await preparingByLink(t);
    const first = unavailable(d.ref, PALM);
    const second = unavailable(d.ref, PLANTAIN);
    await t.h.proposeSubstitution(first, meta());
    walletDown(t, "refund");
    await t.h.proposeSubstitution(second, meta());
    const plantain = line(t, d.draftId, PLANTAIN);
    expect(refunds(t).at(-1)).toMatchObject({ itemId: plantain });
    const before = refunds(t).length;
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(before + 1);
    expect(refunds(t).at(-1)).toEqual(refunds(t).at(-2));

    await t.h.proposeSubstitution(first, meta());
    await t.h.proposeSubstitution(second, meta());
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(before + 1);
  });

  it("before the charge an item only makes the hold smaller: a release names no item", async () => {
    const t = setup();
    const { preparing } = await import("./helpers");
    const d = await preparing(t);
    await t.h.proposeSubstitution(unavailable(d.ref, PALM), meta());
    expect(refunds(t)).toEqual([]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      {
        holdId: t.order(d.draftId).holdId,
        amountCents: 1798,
        idempotencyKey: `${d.draftId}:item:${line(t, d.draftId, PALM)}`,
      },
    ]);
  });
});

describe("the courier's extra (D-022, D-223)", () => {
  it("cancelled with the extra paid by link: the order's refund and the extra's, each its own", async () => {
    const t = setup();
    const d = await agreedExtra(t);
    await paid(t, d.draftId, 200);
    expect(t.order(d.draftId).overCap).toMatchObject({ extraPaid: true, extraByLink: true });
    await t.deliver(deliveryServiceEvents["delivery.failed"], {
      deliveryId: must(t.order(d.draftId).deliveryId),
      orderId: d.draftId,
      provider: "uber_direct",
      reasonCode: "courier_lost",
    });
    expect(refunds(t)).toEqual([
      {
        refType: "order",
        refId: d.draftId,
        amountCents: 3197,
        reasonKind: "delivery_failed",
        reason: "never arrived",
        idempotencyKey: `${d.draftId}:delivery-failed`,
      },
      {
        refType: "order",
        refId: d.draftId,
        amountCents: 200,
        reasonKind: "delivery_failed",
        reason: "never arrived",
        part: "delivery_extra",
        idempotencyKey: `${d.draftId}:refund-extra`,
      },
    ]);
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(2);
  });

  it("an extra paid after its choice closed goes back from its own payment", async () => {
    const t = setup();
    const d = await agreedExtra(t);
    t.advance(31 * MINUTE);
    await t.h.runDue(SWEEP);
    await paid(t, d.draftId, 200);
    expect(refunds(t)).toEqual([
      {
        refType: "order",
        refId: d.draftId,
        amountCents: 200,
        reasonKind: "customer_cancelled",
        reason: "payment after the order closed",
        part: "delivery_extra",
        idempotencyKey: `${d.draftId}:late:extra`,
      },
    ]);
  });

  it("the order's own payment arriving late names no part: it is the order's", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    t.advance(60 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("EXPIRED");
    await paid(t, d.draftId, d.totals.totalCents);
    expect(refunds(t)).toHaveLength(1);
    expect(refunds(t)[0]).not.toHaveProperty("part");
    expect(refunds(t)[0]).not.toHaveProperty("itemId");
  });
});

describe("a step saved before its part was said", () => {
  it("is sent exactly as it was saved, under its own key: never with a part worked out later", async () => {
    const t = setup();
    const d = await agreedExtra(t);
    const item = `${d.draftId}:item:${line(t, d.draftId, PALM)}`;
    const base = { kind: "refund" as const, amountCents: 100 };
    t.order(d.draftId).settlements.push(
      { ...base, key: item, reasonKind: "substitution_refused", reason: "item unavailable" },
      {
        ...base,
        key: `${d.draftId}:refund-extra`,
        reasonKind: "delivery_failed",
        reason: "never arrived",
      },
      {
        ...base,
        key: `${d.draftId}:late:extra`,
        reasonKind: "customer_cancelled",
        reason: "payment after the order closed",
      },
    );
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(3);
    for (const sent of refunds(t)) {
      expect(Object.keys(sent).sort()).toEqual(
        ["amountCents", "idempotencyKey", "reason", "reasonKind", "refId", "refType"].sort(),
      );
    }
    expect(refunds(t).map((r) => r["idempotencyKey"])).toEqual([
      item,
      `${d.draftId}:refund-extra`,
      `${d.draftId}:late:extra`,
    ]);
  });

  it("already taken, it is never asked again: not by the store's repeat, nor by another late payment", async () => {
    const t = setup();
    const d = await agreedExtra(t);
    t.advance(31 * MINUTE);
    await t.h.runDue(SWEEP);
    t.order(d.draftId).settlements.push({
      key: `${d.draftId}:late:extra`,
      kind: "refund",
      amountCents: 200,
      reasonKind: "customer_cancelled",
      reason: "payment after the order closed",
      done: true,
    });
    await paid(t, d.draftId, 200);
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toEqual([]);
  });
});
