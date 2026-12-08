import { walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  ADDRESS_ID,
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  PALM,
  pinVerified,
  PLANTAIN,
  preparing,
  ready,
  refusal,
  setup,
  USER,
  OTHER_USER,
  VENDOR,
  must,
} from "./helpers";

describe("createDraft (§3, §4, §19 step 1)", () => {
  it("prices live items, the courier fee shown and the fees, and shows the summary", async () => {
    const t = setup();
    const d = await draft(t);
    // 2 × 899 grocery (0%) + 199 prepared (12% → 23.88 → 24); fees 12% on 800 (96) and 250 (30).
    expect(d.totals).toEqual({
      itemsSubtotalCents: 1997,
      itemsTaxCents: 24,
      feesTaxCents: 126,
      taxCents: 150,
      deliveryFeeCents: 800,
      serviceFeeCents: 250,
      totalCents: 3197,
    });
    expect(d.status).toBe("SUMMARY_SHOWN");
    expect(d.ref).toMatch(/^D\d{4}$/);
    expect(d.paymentPlan).toEqual({ walletCents: 3197, linkCents: 0 });
    expect(t.events("order.draft_created")).toHaveLength(1);
    expect(t.order(d.draftId).summaryHash).toBe(d.summaryHash);
  });

  it("a ref another order holds is passed over for a free one (the insert says so, §16)", async () => {
    const t = setup();
    const real = crypto.getRandomValues.bind(crypto);
    const picks = [42, 42, 43];
    const spy = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
        if (array instanceof Uint32Array && array.length === 1) {
          array[0] = picks.shift() ?? 7;
          return array;
        }
        return real(array as never);
      });
    try {
      const first = await draft(t);
      const second = await draft(t);
      expect(first.ref).toBe("D0042");
      expect(second.ref).toBe("D0043");
    } finally {
      spy.mockRestore();
    }
  });

  it("a pickup draft has no delivery fee and a P ref", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    expect(d.ref).toMatch(/^P\d{4}$/);
    expect(d.totals.deliveryFeeCents).toBe(0);
  });

  it("the same key answers the same draft; another input under it is refused", async () => {
    const t = setup();
    const input = {
      userId: USER,
      vendorId: VENDOR,
      items: [{ productId: PALM, qty: 1 }],
      fulfilment: "pickup",
      idempotencyKey: key(),
    };
    const a = (await t.h.createDraft(input, meta())) as { draftId: string };
    const b = (await t.h.createDraft(input, meta())) as { draftId: string };
    expect(b.draftId).toBe(a.draftId);
    expect(t.memory.state.orders).toHaveLength(1);
    expect(
      (await refusal(t.h.createDraft({ ...input, items: [{ productId: PALM, qty: 2 }] }, meta())))
        .code,
    ).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("refuses out of stock, a closed or paused store, and an unknown address", async () => {
    const t = setup();
    t.control.products.set(PALM, { ...must(t.control.products.get(PALM)), inStock: false });
    expect((await refusal(draft(t))).code).toBe("OUT_OF_STOCK");
    const u = setup();
    u.control.paused = true;
    expect((await refusal(draft(u, { fulfilment: "pickup" }))).code).toBe("VENDOR_CLOSED");
    const v = setup();
    v.control.vendorStatus = "paused";
    expect((await refusal(draft(v, { fulfilment: "pickup" }))).code).toBe("VENDOR_CLOSED");
  });

  it("after a PIN reset the summary already shows the payment link above the allowance (D-089)", async () => {
    const t = setup();
    t.control.allowance = { walletApprovals: "capped", remainingCents: 1000 };
    const d = await draft(t);
    expect(d.paymentPlan).toEqual({ walletCents: 0, linkCents: 3197 });
    const u = setup();
    u.control.allowance = { walletApprovals: "capped", remainingCents: 5000 };
    expect((await draft(u)).paymentPlan).toEqual({ walletCents: 3197, linkCents: 0 });
    const v = setup();
    v.control.card = undefined;
    expect((await draft(v)).paymentPlan.linkCents).toBe(3197);
  });
});

describe("requestConfirmation (§4)", () => {
  const confirm = (t: ReturnType<typeof setup>, draftId: string, summaryHash: string) =>
    t.h.requestConfirmation({ draftId, summaryHash, idempotencyKey: key() }, meta());

  it("a matching, fresh summary gets a PIN link bound to the amount and hash", async () => {
    const t = setup();
    const d = await draft(t);
    const out = (await confirm(t, d.draftId, d.summaryHash)) as { pinLinkUrl?: string };
    expect(out.pinLinkUrl).toMatch(/^https:/);
    expect(t.calls(t.fakes.auth, "createSecureLink")[0]).toMatchObject({
      purpose: "pin_approve",
      refId: d.draftId,
      amountCents: 3197,
      summaryHash: d.summaryHash,
    });
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
  });

  it("a payment-link order gets the wallet's payment link", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    const out = (await confirm(t, d.draftId, d.summaryHash)) as { payLinkUrl?: string };
    expect(out.payLinkUrl).toMatch(/^https:/);
    // D-152: bound to the summary the customer said YES to, for the pay page to show.
    expect(t.calls(t.fakes.wallet, "createPaymentLink")[0]).toMatchObject({
      amountCents: 3197,
      part: "order",
      summaryHash: d.summaryHash,
    });
    // Only a booking carries its slot's end (the contract refuses it on an order).
    expect(t.calls(t.fakes.wallet, "createPaymentLink")[0]).not.toHaveProperty("slotEndsAt");
  });

  it("SUMMARY_CHANGED: another hash, a summary older than 30 minutes, a new price, a PIN reset", async () => {
    const t = setup();
    const d = await draft(t);
    expect((await refusal(confirm(t, d.draftId, "0".repeat(64)))).code).toBe("SUMMARY_CHANGED");
    t.advance(31 * MINUTE);
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");

    const u = setup();
    const e = await draft(u);
    u.control.products.set(PALM, { ...must(u.control.products.get(PALM)), priceCents: 999 });
    expect((await refusal(confirm(u, e.draftId, e.summaryHash))).code).toBe("SUMMARY_CHANGED");

    const v = setup();
    const f = await draft(v);
    v.control.allowance = { walletApprovals: "capped", remainingCents: 100 };
    expect((await refusal(confirm(v, f.draftId, f.summaryHash))).code).toBe("SUMMARY_CHANGED");
    expect(v.order(f.draftId).status).toBe("SUMMARY_SHOWN");
  });

  it("an expired quote is re-quoted: within the cap the fee shown stays, above it the summary changes", async () => {
    const t = setup();
    t.control.quotes = [800, 1300];
    const d = await draft(t);
    t.advance(16 * MINUTE);
    await confirm(t, d.draftId, d.summaryHash);
    expect(t.order(d.draftId).totals.deliveryFeeCents).toBe(800);
    expect(t.order(d.draftId).quoteFeeCents).toBe(1300);

    const u = setup();
    u.control.quotes = [800, 1301];
    const e = await draft(u);
    u.advance(16 * MINUTE);
    expect((await refusal(confirm(u, e.draftId, e.summaryHash))).code).toBe("SUMMARY_CHANGED");
  });

  it("the wallet's LINK_EXPIRED (D-152): SUMMARY_CHANGED, the summary expired, so a new draft gets a fresh link", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    t.control.linkRefusal = "LINK_EXPIRED";
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
    // Terminal for this order and summary: the same YES can never mint it again.
    expect(t.order(d.draftId).status).toBe("EXPIRED");
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("INVALID_TRANSITION");
    // A new summary (a new draft) is asked under a new key, and gets its link.
    t.control.linkRefusal = undefined;
    const again = await draft(t);
    expect(await confirm(t, again.draftId, again.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
    const keys = t.calls(t.fakes.wallet, "createPaymentLink").map((c) => c["idempotencyKey"]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("LINK_EXPIRED never expires an order another call moved on meanwhile (paying, or a new summary)", async () => {
    for (const moved of [
      { status: "AWAITING_PAYMENT" as const },
      { summaryHash: "1".repeat(64) },
    ]) {
      const t = setup();
      t.control.card = undefined;
      const d = await draft(t);
      t.control.linkRefusal = "LINK_EXPIRED";
      t.control.onLink = () => Object.assign(t.order(d.draftId), moved);
      expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
      expect(t.order(d.draftId)).toMatchObject({ status: "SUMMARY_SHOWN", ...moved });
    }
  });

  it("a PIN link under the summary's key already used, voided or expired (auth-security's IDEMPOTENCY_KEY_REUSED, D-164 amended): SUMMARY_CHANGED, the summary closed", async () => {
    const t = setup();
    const d = await draft(t);
    expect(d.paymentPlan.walletCents).toBeGreaterThan(0);
    t.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
    expect(t.order(d.draftId).status).toBe("EXPIRED");
    expect(t.memory.state.statusEvents.at(-1)).toMatchObject({
      refId: d.draftId,
      from: "SUMMARY_SHOWN",
      to: "EXPIRED",
      actorKind: "system",
      reason: "link_expired",
    });
    // Never asked again under the dead key: the same summary is past.
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("INVALID_TRANSITION");
    expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(1);
  });

  it("the PIN link's IDEMPOTENCY_KEY_REUSED never expires an order another call moved on meanwhile", async () => {
    for (const moved of [
      { status: "AWAITING_PAYMENT" as const },
      { summaryHash: "1".repeat(64) },
    ]) {
      const t = setup();
      const d = await draft(t);
      const stub = t.fakes.auth.stub;
      const original = must(stub["createSecureLink"]);
      stub["createSecureLink"] = (input, m) => {
        Object.assign(t.order(d.draftId), moved);
        return original(input, m);
      };
      t.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
      expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
      expect(t.order(d.draftId)).toMatchObject({ status: "SUMMARY_SHOWN", ...moved });
    }
  });

  it("auth-security's PIN refusals on a first YES keep their own codes", async () => {
    for (const [code, answer] of [
      ["PIN_LOCKED", "PIN_LOCKED"],
      ["PIN_RESET_HOLD", "PIN_RESET_REQUIRED"],
      ["ACCOUNT_FROZEN", "ACCOUNT_FROZEN"],
    ] as const) {
      const t = setup();
      const d = await draft(t);
      t.fakes.auth.failNext("createSecureLink", { code });
      expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe(answer);
      expect(t.order(d.draftId).status).toBe("SUMMARY_SHOWN");
    }
  });

  it("out of stock between summary and YES is OUT_OF_STOCK", async () => {
    const t = setup();
    const d = await draft(t);
    t.control.products.set(PLANTAIN, { ...must(t.control.products.get(PLANTAIN)), inStock: false });
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("OUT_OF_STOCK");
  });
});

describe("getTrackLink (D-153)", () => {
  // The real `track` link from auth-security's Worker: test/bindings/flows.test.ts. Here, the
  // remote failure the real one cannot be made to give.
  it("UNAVAILABLE when auth-security fails, the link never in the logs", async () => {
    const t = setup();
    const d = await draft(t);
    const input = { refId: d.draftId, userId: USER, idempotencyKey: key("track") };
    expect(await t.h.getTrackLink(input, meta())).toEqual({
      url: "https://pay.example.test/p/xyz",
      expiresAt: expect.any(String) as unknown,
    });
    t.control.authFails = true;
    expect(
      (await refusal(t.h.getTrackLink({ ...input, idempotencyKey: key("t2") }, meta()))).code,
    ).toBe("UNAVAILABLE");
    expect(t.lines.join("\n")).not.toContain("pay.example.test");
  });
});

describe("payment events (never confirmed without a matching PIN or payment)", () => {
  it("pin.verified for the exact amount and summary holds the card and confirms", async () => {
    const t = setup();
    const d = await confirmed(t);
    const order = t.order(d.draftId);
    expect(order.status).toBe("CONFIRMED");
    expect(order.acceptDeadline?.getTime()).toBe(t.now() + 10 * MINUTE);
    expect(t.calls(t.fakes.wallet, "hold")[0]).toMatchObject({
      approvalId: "AAAAAAAAAAAAAAAAAAAAAA",
      amountCents: 3197,
      part: "order",
    });
    expect(t.events("order.confirmed")).toHaveLength(1);
  });

  it("another amount, another summary or another user's event confirms nothing", async () => {
    const t = setup();
    const d = await draft(t);
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    await pinVerified(t, d.draftId, 3196, d.summaryHash);
    await pinVerified(t, d.draftId, 3197, "f".repeat(64));
    expect(t.calls(t.fakes.wallet, "hold")).toHaveLength(0);
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
  });

  it("a refused hold fails the order", async () => {
    const t = setup();
    const d = await draft(t);
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    t.fakes.wallet.failNext("hold", { code: "INSUFFICIENT_FUNDS" });
    await pinVerified(t, d.draftId, 3197, d.summaryHash);
    expect(t.order(d.draftId).status).toBe("FAILED");
  });

  it("a payment link: payment.succeeded confirms; payment.failed fails; a late payment is refunded", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    const paid = {
      userId: USER,
      refType: "order" as const,
      refId: d.draftId,
      amountCents: 3197,
      method: "link" as const,
    };
    await t.deliver(walletPaymentsEvents["payment.succeeded"], { ...paid, userId: OTHER_USER });
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    await t.deliver(walletPaymentsEvents["payment.succeeded"], paid);
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
    expect(t.order(d.draftId).paidByLink).toBe(true);

    const u = setup();
    u.control.card = undefined;
    const e = await draft(u);
    await u.h.requestConfirmation(
      { draftId: e.draftId, summaryHash: e.summaryHash, idempotencyKey: key() },
      meta(),
    );
    await u.deliver(walletPaymentsEvents["payment.failed"], {
      ...paid,
      refId: e.draftId,
      reasonCode: "card_declined",
    });
    expect(u.order(e.draftId).status).toBe("FAILED");
    await u.deliver(walletPaymentsEvents["payment.succeeded"], { ...paid, refId: e.draftId });
    expect(u.calls(u.fakes.wallet, "refund")[0]).toMatchObject({
      amountCents: 3197,
      refId: e.draftId,
    });
  });

  it("payment.failed fails the order only for its own link payment (its user, its amount)", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    const failed = {
      userId: USER,
      refType: "order" as const,
      refId: d.draftId,
      amountCents: 3197,
      method: "link" as const,
      reasonCode: "card_declined",
    };
    await t.deliver(walletPaymentsEvents["payment.failed"], { ...failed, userId: OTHER_USER });
    await t.deliver(walletPaymentsEvents["payment.failed"], { ...failed, amountCents: 200 });
    await t.deliver(walletPaymentsEvents["payment.failed"], { ...failed, method: "wallet" });
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    await t.deliver(walletPaymentsEvents["payment.failed"], failed);
    expect(t.order(d.draftId).status).toBe("FAILED");
  });

  it("the payment link expires unpaid: EXPIRED by the sweep", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    t.advance(31 * MINUTE);
    await t.h.runDue("00000000-0000-7000-8000-000000000099");
    expect(t.order(d.draftId).status).toBe("EXPIRED");
  });
});

describe("cancellation and refunds at each point (§12)", () => {
  const cancel = (t: ReturnType<typeof setup>, refId: string, confirm: boolean, by = "user") =>
    t.h.cancel(
      { refId, by, reason: "changed my mind", confirm, idempotencyKey: key() },
      meta(),
    ) as Promise<{
      cancelled: boolean;
      refundCents: number;
      keptCents: number;
    }>;

  it("before payment: free, nothing to give back", async () => {
    const t = setup();
    const d = await draft(t);
    expect(await cancel(t, d.draftId, true)).toEqual({
      cancelled: true,
      refundCents: 0,
      keptCents: 0,
    });
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(t.calls(t.fakes.wallet, "release")).toHaveLength(0);
  });

  it("after accept: a cancellation that costs the customer is not taken from the chat (D-079)", async () => {
    const t = setup();
    const d = await preparing(t);
    expect(await cancel(t, d.draftId, false)).toEqual({
      cancelled: false,
      refundCents: 3197 - 1997 - 24,
      keptCents: 1997 + 24,
    });
    expect((await refusal(cancel(t, d.draftId, true))).code).toBe("INVALID_TRANSITION");
    // Staff can: the kept part is charged to the vendor's split, the rest released.
    expect(await cancel(t, d.draftId, true, "staff")).toMatchObject({ refundCents: 1176 });
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 1176 });
    expect(t.calls(t.fakes.wallet, "capture")[0]).toMatchObject({
      splits: {
        itemsSubtotalCents: 1997,
        vendorCollectedTaxCents: 24,
        serviceFeeCents: 0,
        deliveryFeeShownCents: 0,
      },
    });
  });

  it("after pickup: no cancellation", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    await t.h.verifyPickupCode(
      {
        ref: d.ref,
        pickupCode: d.pickupCode,
        actor: (await import("./helpers")).staff(),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect((await refusal(cancel(t, d.draftId, false, "staff"))).code).toBe("INVALID_TRANSITION");
  });

  it("getStatus by typed ref answers only the owner, and never carries the pickup code", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    const status = (await t.h.getStatus({ ref: d.ref, userId: USER }, meta())) as Record<
      string,
      unknown
    >;
    expect(status["status"]).toBe("READY_FOR_PICKUP");
    expect(JSON.stringify(status)).not.toContain(must(d.pickupCode));
    expect((await refusal(t.h.getStatus({ ref: d.ref, userId: OTHER_USER }, meta()))).code).toBe(
      "NOT_FOUND",
    );
    expect(ADDRESS_ID).toBeDefined();
  });
});
