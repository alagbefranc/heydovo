import { describe, expect, it } from "vitest";

import { noVault, vaultFrom } from "../src/deps";
import wrangler from "../wrangler.jsonc?raw";
import { cardShare } from "../src/money";
import { summaryHash } from "../src/summary";
import { deliveryServiceEvents, userServiceEvents } from "@heydovo/contracts";

import {
  confirmedWith,
  draft,
  key,
  meta,
  must,
  PALM,
  pinVerified,
  PLANTAIN,
  refusal,
  setup,
  staff,
  STAFF_A,
  USER,
} from "./helpers";

/**
 * Step 6 (D-156 item 1, D-089 items 4 and 5, D-159): a saved card pays. The Vault's default card
 * (the wallet's `getDefaultCard`, behind VAULT_ENABLED) decides a PIN plan and is named on the
 * summary; the PIN's `pin.verified` carries the card chosen on the approve page and the points, and
 * both go to the wallet's hold exactly as approved; a refund of an order paid partly with points
 * gives the card its share.
 */

const CARD = "00000000-0000-7000-8000-0000000000c7";
const OTHER_CARD = "00000000-0000-7000-8000-0000000000c8";
const visa = { cardId: CARD, brand: "visa", last4: "4242" };

describe("the Vault's default card decides the plan and is named on the summary", () => {
  it("a saved card: a PIN plan for the total, the card named, its id in the summary's hash", async () => {
    const t = setup();
    t.control.card = visa;
    const d = await draft(t);
    expect(d.paymentPlan).toEqual({ walletCents: d.totals.totalCents, linkCents: 0 });
    expect(d.savedCard).toEqual({ brand: "Visa", last4: "4242" });
    // The same order on another card is another summary.
    const u = setup();
    u.control.card = { ...visa, cardId: OTHER_CARD };
    expect((await draft(u)).summaryHash).not.toBe(d.summaryHash);
  });

  it("the wallet's brand (Stripe's lowercase word) is named as people say it, on the draft and the order", async () => {
    for (const [brand, label] of [
      ["visa", "Visa"],
      ["mastercard", "Mastercard"],
      ["amex", "American Express"],
      ["discover", "Discover"],
      ["diners", "Diners Club"],
      ["jcb", "JCB"],
      ["unionpay", "UnionPay"],
      ["interac", "Interac"],
    ] as const) {
      const t = setup();
      t.control.card = { ...visa, brand };
      const d = await draft(t);
      expect(d.savedCard).toEqual({ brand: label, last4: "4242" });
      expect(t.order(d.draftId).savedCard).toEqual({ cardId: CARD, brand: label, last4: "4242" });
    }
  });

  it("a brand we cannot name (Stripe's 'unknown', or an object's own property): a payment link, logged with the word only", async () => {
    for (const brand of ["unknown", "constructor", "eftpos_au"]) {
      const t = setup();
      t.control.card = { ...visa, brand };
      const d = await draft(t);
      expect(d.paymentPlan).toEqual({ walletCents: 0, linkCents: d.totals.totalCents });
      expect(d.savedCard).toBeUndefined();
      const logged = t.lines.join("\n");
      expect(logged).toMatch(/"message":"vault_card_unnamed"/);
      expect(logged).toContain(`"brand":"${brand}"`);
      expect(logged).not.toContain("4242");
      expect(logged).not.toContain(CARD);
    }
  });

  it("no saved card, or PIN payments blocked: a payment link, no card named", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    expect(d.paymentPlan).toEqual({ walletCents: 0, linkCents: d.totals.totalCents });
    expect(d.savedCard).toBeUndefined();
    const u = setup();
    u.control.card = visa;
    u.control.allowance = { walletApprovals: "blocked" };
    const e = await draft(u);
    expect(e.paymentPlan.walletCents).toBe(0);
    expect(e.savedCard).toBeUndefined();
  });

  it("a link plan's hash is what it was before step 6 (no card field)", async () => {
    const fields = {
      vendorId: "v",
      locationId: "l",
      fulfilment: "pickup" as const,
      items: [{ productId: "p", qty: 1, unitPriceCents: 100 }],
      addressId: null,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      taxCents: 0,
      totalCents: 350,
      paymentPlan: { walletCents: 0, linkCents: 350 },
    };
    expect(await summaryHash({ ...fields, savedCardId: undefined })).toBe(
      await summaryHash(fields),
    );
  });

  it("the default card changed in the Vault, or removed, after the summary: SUMMARY_CHANGED at the YES", async () => {
    for (const next of [{ ...visa, cardId: OTHER_CARD }, undefined]) {
      const t = setup();
      t.control.card = visa;
      const d = await draft(t);
      t.control.card = next;
      const out = await refusal(
        t.h.requestConfirmation(
          { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
          meta(),
        ),
      );
      expect(out.code).toBe("SUMMARY_CHANGED");
      expect(t.calls(t.fakes.auth, "createSecureLink")).toEqual([]);
    }
  });

  it("the wallet cannot say: the plan is a payment link (always works), logged, never a failed draft", async () => {
    const t = setup();
    t.control.cardFails = true;
    const d = await draft(t);
    expect(d.paymentPlan).toEqual({ walletCents: 0, linkCents: d.totals.totalCents });
    expect(t.lines.join("\n")).toMatch(/"message":"vault_unavailable"/);
  });

  it('VAULT_ENABLED: the wallet\'s read only when exactly "true"; otherwise no card for anyone', async () => {
    const asked: string[] = [];
    const wallet = {
      getDefaultCard: (input: { userId: string }) => {
        asked.push(input.userId);
        return Promise.resolve({ card: visa });
      },
    };
    expect(vaultFrom("false", wallet as never)).toBe(noVault);
    expect(vaultFrom(undefined, wallet as never)).toBe(noVault);
    expect(await vaultFrom("true", wallet as never).defaultCard(USER, "c")).toEqual(visa);
    expect(asked).toEqual([USER]);
    expect(await noVault.defaultCard(USER, "c")).toBeUndefined();
  });

  it('wrangler.jsonc: off at the top level (local, and the names production takes), "true" for staging only', () => {
    const values = [...wrangler.matchAll(/"VAULT_ENABLED": "([^"]*)"/g)].map((m) => m[1]);
    expect(values).toEqual(["false", "true"]);
    const staging = wrangler.slice(wrangler.indexOf('"staging": {'));
    expect(staging).toMatch(/"VAULT_ENABLED": "true"/);
    expect(wrangler.slice(0, wrangler.indexOf('"env": {'))).toMatch(/"VAULT_ENABLED": "false"/);
  });
});

describe("pin.verified: the card and the points the PIN approved go to the hold exactly", () => {
  it("the card amount is the total less 100 cents a point; the hold carries the card and the points; the order keeps them", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: OTHER_CARD, pointsUsed: 2 });
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
    expect(t.calls(t.fakes.wallet, "hold")).toEqual([
      expect.objectContaining({
        amountCents: d.totals.totalCents - 200,
        savedCardId: OTHER_CARD,
        pointsUsed: 2,
        part: "order",
      }),
    ]);
    expect(t.order(d.draftId).pointsUsed).toBe(2);
  });

  it("no points: none sent (absent stays absent), the whole total on the card", async () => {
    const t = setup();
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD });
    const hold = t.calls(t.fakes.wallet, "hold")[0];
    expect(hold).toMatchObject({ amountCents: d.totals.totalCents, savedCardId: CARD });
    expect(hold).not.toHaveProperty("pointsUsed");
    expect(t.order(d.draftId).pointsUsed).toBe(0);
  });

  it("points above the service fee plus commission, or a card amount that does not add up, confirm nothing", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    // A small pickup: Plantain chips $1.99, commission 5% ($0.10), service fee $2.50: at most 2 points.
    const d = await draft(t, {
      fulfilment: "pickup",
      items: [{ productId: "00000000-0000-7000-8000-0000000000d3", qty: 1 }],
    });
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    const total = d.totals.totalCents;
    await pinVerified(t, d.draftId, total - 300, d.summaryHash, {
      savedCardId: CARD,
      pointsUsed: 3,
    });
    await pinVerified(t, d.draftId, total - 100, d.summaryHash, {
      savedCardId: CARD,
      pointsUsed: 2,
    });
    expect(t.calls(t.fakes.wallet, "hold")).toEqual([]);
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    // Two points fit, with the amount that adds up.
    await pinVerified(t, d.draftId, total - 200, d.summaryHash, {
      savedCardId: CARD,
      pointsUsed: 2,
    });
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
  });
});

describe("a refund of an order paid partly with points gives the card its share (D-159)", () => {
  it("cardShare: in proportion to what the card paid, rounded down; a whole refund is all the card paid", () => {
    const order = { paymentPlan: { walletCents: 3000, linkCents: 0 }, pointsUsed: 2 };
    expect(cardShare(order, 3000)).toBe(2800);
    expect(cardShare(order, 1000)).toBe(933);
    expect(cardShare(order, 0)).toBe(0);
    expect(cardShare({ ...order, pointsUsed: 0 }, 1000)).toBe(1000);
    // A link payment never carries points.
    expect(
      cardShare({ paymentPlan: { walletCents: 0, linkCents: 3000 }, pointsUsed: 0 }, 1000),
    ).toBe(1000);
  });

  it("a cancellation before acceptance: the card gets all it paid back (the total less the points), and the customer is told that amount", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 2 });
    const cash = d.totals.totalCents - 200;
    const quote = (await t.h.cancel(
      {
        refId: d.draftId,
        by: "user",
        reason: "changed my mind",
        confirm: false,
        idempotencyKey: key(),
      },
      meta(),
    )) as { refundCents: number };
    expect(quote.refundCents).toBe(cash);
    await t.h.cancel(
      {
        refId: d.draftId,
        by: "user",
        reason: "changed my mind",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    const releases = t.calls(t.fakes.wallet, "release");
    expect(releases).toHaveLength(1);
    expect(releases[0]?.["amountCents"]).toBeUndefined();
    expect(t.events("order.cancelled")[0]?.data).toMatchObject({ refundCents: cash });
  });
});

describe("points stay off until the wallet fix (the owner, 2026-12-07: POINTS_ENABLED, D-159)", () => {
  it("off, the default: an approval with points confirms nothing and places no hold (no money moves)", async () => {
    const t = setup();
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 1 });
    expect(t.calls(t.fakes.wallet, "hold")).toEqual([]);
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    expect(t.order(d.draftId).pointsUsed).toBe(0);
    expect(t.lines.join("\n")).toMatch(/"message":"points_off"/);
    // The same order approved without points is confirmed.
    await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash, { savedCardId: CARD });
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
  });

  it('wrangler.jsonc: POINTS_ENABLED "false" everywhere, staging included', () => {
    const values = [...wrangler.matchAll(/"POINTS_ENABLED": "([^"]*)"/g)].map((m) => m[1]);
    expect(values).toEqual(["false", "false"]);
  });
});

describe("rounding never strands a hold (D-159; the reviews of 2026-12-07)", () => {
  it("an item released in part, then everything left given back: the second release is whole (no amount), so the hold ends and the points come back", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 2 });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    // Plantain chips ($1.99 and its tax) removed: the card's share of it released.
    await t.h.proposeSubstitution(
      {
        ref: d.ref,
        productId: PLANTAIN,
        substituteProductId: null,
        actor: staff(STAFF_A, "sms"),
        idempotencyKey: key(),
      },
      meta(),
    );
    const order = t.order(d.draftId);
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({
      amountCents: cardShare(order, 223),
    });
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.deliver(deliveryServiceEvents["delivery.failed"], {
      deliveryId: must(t.order(d.draftId).deliveryId),
      orderId: d.draftId,
      provider: "uber_direct",
      reasonCode: "courier_lost",
    });
    expect(t.order(d.draftId).status).toBe("DELIVERY_FAILED");
    const releases = t.calls(t.fakes.wallet, "release");
    expect(releases).toHaveLength(2);
    expect(releases[1]?.["amountCents"]).toBeUndefined();
  });

  it("a large item removed (worth more than what is left of the order): a partial release by its share, never the whole hold of an order still going ahead", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 2 });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    // Palm oil, two at $8.99: more than the chips, the fees and the delivery left after it.
    await t.h.proposeSubstitution(
      {
        ref: d.ref,
        productId: PALM,
        substituteProductId: null,
        actor: staff(STAFF_A, "sms"),
        idempotencyKey: key(),
      },
      meta(),
    );
    const order = t.order(d.draftId);
    expect(order.status).toBe("PREPARING");
    const removed = d.totals.totalCents - order.totals.totalCents;
    expect(removed).toBeGreaterThan(order.totals.totalCents);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: cardShare(order, removed) }),
    ]);
  });

  it("an item removed, then the courier over the cap and the order cancelled: the cancel's release is whole (no amount)", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 2 });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.proposeSubstitution(
      {
        ref: d.ref,
        productId: PLANTAIN,
        substituteProductId: null,
        actor: staff(STAFF_A, "sms"),
        idempotencyKey: key(),
      },
      meta(),
    );
    // The courier now costs far more than the fee shown plus the cap.
    t.control.quotes = [800, 1500, 1500];
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    expect(t.events("delivery.over_cap")).toHaveLength(1);
    await t.h.chooseOverCapOption(
      { orderId: d.draftId, userId: USER, choice: "cancel", idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    const releases = t.calls(t.fakes.wallet, "release");
    expect(releases).toHaveLength(2);
    expect(releases[0]).toMatchObject({ amountCents: cardShare(t.order(d.draftId), 223) });
    expect(releases[1]?.["amountCents"]).toBeUndefined();
  });

  it("every item removed and no courier booked, then cancelled: nothing is kept, so the release is whole and nothing is captured", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 2 });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    for (const productId of [PLANTAIN, PALM]) {
      await t.h.proposeSubstitution(
        {
          ref: d.ref,
          productId,
          substituteProductId: null,
          actor: staff(STAFF_A, "sms"),
          idempotencyKey: key(),
        },
        meta(),
      );
    }
    expect(t.order(d.draftId).totals.itemsSubtotalCents).toBe(0);
    await t.h.cancel(
      {
        refId: d.draftId,
        by: "user",
        reason: "nothing left",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    const releases = t.calls(t.fakes.wallet, "release");
    expect(releases).toHaveLength(3);
    expect(releases[2]?.["amountCents"]).toBeUndefined();
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
  });

  it("without points nothing changes: a whole give-back still names its amount", async () => {
    const t = setup();
    t.control.card = visa;
    const d = await confirmedWith(t, { savedCardId: CARD });
    await t.h.cancel(
      {
        refId: d.draftId,
        by: "user",
        reason: "changed my mind",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents }),
    ]);
  });
});

describe("the Vault read at the YES, and when the plan can only be a link", () => {
  it("the wallet not answering at the YES: UNAVAILABLE (try again), never SUMMARY_CHANGED, and no link minted", async () => {
    const t = setup();
    t.control.card = visa;
    const d = await draft(t);
    t.control.cardFails = true;
    const out = await refusal(
      t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
        meta(),
      ),
    );
    expect(out.code).toBe("UNAVAILABLE");
    expect(t.calls(t.fakes.auth, "createSecureLink")).toEqual([]);
    // Answering again, the same YES goes through.
    t.control.cardFails = false;
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
  });

  it("a summary that names no card (a payment link): the wallet not answering at the YES changes nothing, the link goes out", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    expect(d.paymentPlan.walletCents).toBe(0);
    t.control.cardFails = true;
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    expect(t.calls(t.fakes.wallet, "createPaymentLink")).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents }),
    ]);
    expect(t.lines.join("\n")).toMatch(/"message":"vault_unavailable"/);
  });

  it("PIN payments blocked, or an amount above the post-reset cap: the wallet is not asked (a link either way)", async () => {
    for (const allowance of [
      { walletApprovals: "blocked" as const },
      { walletApprovals: "capped" as const, remainingCents: 100 },
    ]) {
      const t = setup();
      t.control.card = { ...visa, brand: "unknown" };
      t.control.allowance = allowance;
      let asked = 0;
      const vault = t.deps.vault;
      t.deps.vault = {
        defaultCard: (userId, correlationId) => {
          asked += 1;
          return vault.defaultCard(userId, correlationId);
        },
      };
      const d = await draft(t);
      expect(d.paymentPlan.walletCents).toBe(0);
      expect(asked).toBe(0);
      // Nothing to log about a card nobody read.
      expect(t.lines.join("\n")).not.toMatch(/vault_card_unnamed/);
    }
  });
});

describe("the card on an order is erased with the account (§22; the reviews of 2026-12-07)", () => {
  it("user.closed clears the summary's card on every order of that person at once, a pickup order included; another person's stays", async () => {
    const t = setup();
    t.control.card = visa;
    const delivery = await confirmedWith(t, { savedCardId: CARD });
    const pickup = await draft(t, { fulfilment: "pickup" });
    expect(t.order(pickup.draftId).savedCard).toBeDefined();
    const other = setup();
    other.control.card = visa;
    const kept = await draft(other);
    await t.deliver(userServiceEvents["user.closed"], {
      userId: USER,
      mode: "delete",
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * 86_400_000).toISOString(),
    });
    expect(t.order(delivery.draftId).savedCard).toBeUndefined();
    expect(t.order(pickup.draftId).savedCard).toBeUndefined();
    expect(other.order(kept.draftId).savedCard).toBeDefined();
  });
});
