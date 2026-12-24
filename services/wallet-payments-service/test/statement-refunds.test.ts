import { PERSON_DECIDED_REFUNDS, RefundReasonKind } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { harness, homeWeek, key, meta, placeHold, splits, VENDOR, withCard } from "./helpers";
import type { Harness } from "./helpers";

/**
 * The refund figure a store reads (the owner, 2026-12-23): what refunds took off its credit in the
 * ledger, for every reason and every refund, in the month they were made on the store's calendar.
 * Each test makes real charges and refunds and reads the lines they posted on the store's payable.
 */

const PAYABLE = `vendor_payable:${VENDOR}`;
const HOUR = 3_600_000;
const actor = (role: "owner" | "manager" = "owner") => ({
  kind: "vendor" as const,
  id: uuidv7(),
  vendorId: VENDOR,
  role,
  locationIds: [],
  vendorStatus: "approved" as const,
  via: "portal" as const,
});
const DECEMBER = { from: "2026-12-01", to: "2026-12-31" };
const JANUARY = { from: "2027-01-01", to: "2027-01-31" };

type Splits = Parameters<typeof splits>[0];
type Reason = (typeof RefundReasonKind.options)[number];

/** 5182 charged by default: 4000 of items less 200 is the store's 3800; the rest is not its money. */
async function charged(t: Harness, over: Splits = {}) {
  const s = splits(over);
  const { holdId, refId } = await placeHold(t, {
    amountCents: s.itemsSubtotalCents + s.vendorCollectedTaxCents + 250 + 133 + 799,
  });
  await t.h.capture({ holdId, splits: s, idempotencyKey: key() }, meta());
  return refId;
}

/** Money back for an order (or a booking), as order-booking asks for it. */
const refund = (
  t: Harness,
  refId: string,
  amountCents: number,
  reasonKind: Reason,
  over: { refType?: "order" | "booking" } = {},
) =>
  t.h.refund(
    {
      refType: "order",
      refId,
      amountCents,
      reasonKind,
      reason: "test",
      idempotencyKey: key(),
      ...over,
    },
    meta(),
  );

/** What the ledger moved on the store's payable, by kind of posting; positive: taken from it. */
const moved = (t: Harness, kinds: string[]) =>
  t.db.state.posts
    .filter((p) => kinds.includes(p.kind))
    .flatMap((p) => p.lines)
    .filter((l) => l.account === PAYABLE)
    .reduce((a, l) => a + l.amountCents, 0);

/** The month as every read shows it: the statement's page and file, and the earnings Home reads. */
async function shown(t: Harness, period = DECEMBER) {
  const page = (await t.h.getVendorStatement(
    { actor: actor(), period, format: "json" },
    meta(),
  )) as { lines: Record<string, number>[] };
  const file = (await t.h.getVendorStatement(
    { actor: actor(), period, format: "csv" },
    meta(),
  )) as { csv: string };
  const line = page.lines[0] ?? {};
  const refundsCents = line["refundsCents"];
  const [header, row] = file.csv.split("\r\n").map((l) => l.split(","));
  expect(row?.[header?.indexOf('"refunds_cents"') ?? -1], "csv").toBe(`"${String(refundsCents)}"`);
  const earnings = (role: "owner" | "manager", of: typeof period) =>
    t.h.getVendorEarnings({ actor: actor(role), period: of }, meta());
  expect(await earnings("owner", period)).toMatchObject({ refundsCents });
  // Home's week, the only one a manager may ask for: the owner's own figures.
  const week = homeWeek("America/Toronto", t.now());
  const own = (await earnings("owner", week)) as Record<string, number>;
  expect(await earnings("manager", week)).toMatchObject({
    salesCents: own["salesCents"],
    refundsCents: own["refundsCents"],
  });
  return {
    salesCents: line["salesCents"] ?? NaN,
    commissionCents: line["commissionCents"] ?? NaN,
    taxCollectedCents: line["taxCollectedCents"] ?? NaN,
    refundsCents: refundsCents ?? NaN,
  };
}

describe("a store's refund figure is what refunds took off its credit (the owner, 2026-12-23)", () => {
  it("a partial refund the store bears: all of it, up to its share", async () => {
    const t = harness();
    withCard(t);
    await refund(t, await charged(t), 1000, "vendor_declined");
    expect(moved(t, ["refund"])).toBe(1000);
    expect((await shown(t)).refundsCents).toBe(1000);
  });

  it("a partial refund for another reason: the store's part of it, not nothing", async () => {
    const t = harness();
    withCard(t);
    // 2591 is half of 5182, so half of the store's 3800.
    await refund(t, await charged(t), 2591, "customer_cancelled");
    expect(moved(t, ["refund"])).toBe(1900);
    expect((await shown(t)).refundsCents).toBe(1900);
  });

  it("a refund larger than the store's share: its share, never the customer's fee, tax and delivery", async () => {
    const t = harness();
    withCard(t);
    await refund(t, await charged(t), 5182, "vendor_declined");
    expect(moved(t, ["refund"])).toBe(3800);
    expect((await shown(t)).refundsCents).toBe(3800);
  });

  it("two refunds on one order: both, together never above its share", async () => {
    const t = harness();
    withCard(t);
    const refId = await charged(t);
    await refund(t, refId, 3000, "vendor_declined");
    expect((await shown(t)).refundsCents).toBe(3000);
    await refund(t, refId, 2182, "customer_cancelled");
    expect(moved(t, ["refund"])).toBe(3800);
    expect((await shown(t)).refundsCents).toBe(3800);
  });

  it("one refund on a booking charged in two parts (D-166 item 3) counts once", async () => {
    const t = harness();
    withCard(t);
    const part = async (
      itemsSubtotalCents: number,
      options: { refId?: string; part?: "final_extra" },
    ) => {
      const hold = await placeHold(t, {
        refType: "booking",
        amountCents: itemsSubtotalCents,
        ...options,
      });
      await t.h.capture(
        {
          holdId: hold.holdId,
          splits: splits({
            itemsSubtotalCents,
            commissionBps: 800,
            commissionCents: itemsSubtotalCents * 0.08,
            serviceFeeCents: 0,
            feesTaxCents: 0,
            deliveryFeeShownCents: 0,
            deliveryBookedFeeCents: undefined,
            deliveryProvider: undefined,
          }),
          idempotencyKey: key(),
        },
        meta(),
      );
      return hold.refId;
    };
    const refId = await part(10000, {});
    await part(5000, { refId, part: "final_extra" });
    await refund(t, refId, 1000, "vendor_declined", { refType: "booking" });
    expect(moved(t, ["refund"])).toBe(1000);
    expect((await shown(t)).refundsCents).toBe(1000);
  });

  it("every reason of the contract shows what its refund took from the store", async () => {
    // Of 2000 given back: the store's fault, all of it; Hey Dovo's gift, none; any other, its part.
    const fault = ["vendor_declined", "substitution_refused", "item_issue"];
    const gift = ["goodwill", "other"];
    for (const reasonKind of RefundReasonKind.options) {
      const t = harness();
      withCard(t);
      const refId = await charged(t);
      const bound = { refType: "order" as const, refId, amountCents: 2000 };
      const person = (PERSON_DECIDED_REFUNDS as readonly string[]).includes(reasonKind);
      const input = {
        ...bound,
        reasonKind,
        reason: "test",
        idempotencyKey: key(),
        ...(reasonKind === "item_issue"
          ? { itemId: uuidv7(), evidenceKeys: ["evidence/photo-1"] }
          : {}),
        ...(person
          ? { approvalIds: [t.auth.staffApprove("staff-1", { action: "refund", ...bound })] }
          : {}),
      };
      if (reasonKind === "no_courier" || reasonKind === "no_courier_pickup") {
        // In the contract, not taken yet (D-241): refused, so it takes nothing from anybody.
        await expect(t.h.refund(input, meta())).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
        });
        expect(moved(t, ["refund"]), reasonKind).toBe(0);
        continue;
      }
      await (gift.includes(reasonKind) ? t.h.refundAdmin : t.h.refund)(input, meta());
      const taken = fault.includes(reasonKind) ? 2000 : gift.includes(reasonKind) ? 0 : 1467;
      expect(moved(t, ["refund"]), reasonKind).toBe(taken);
      expect((await shown(t)).refundsCents, reasonKind).toBe(taken);
    }
  });

  it("money given back before the charge never reached the store: no refund", async () => {
    const t = harness();
    withCard(t);
    const { holdId, refId } = await placeHold(t);
    await refund(t, refId, 1000, "substitution_refused");
    await t.h.capture(
      {
        holdId,
        splits: splits({ itemsSubtotalCents: 3000, commissionCents: 150 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(moved(t, ["refund"])).toBe(0);
    expect(await shown(t)).toMatchObject({ salesCents: 3000, refundsCents: 0 });
  });

  it("a refund the month after the sale is that month's; the sale's month does not change", async () => {
    const t = harness();
    withCard(t);
    const refId = await charged(t);
    const before = await shown(t, DECEMBER);
    t.advance(Date.parse("2027-01-10T17:00:00.000Z") - t.now());
    await refund(t, refId, 1000, "vendor_declined");
    expect(await shown(t, DECEMBER)).toEqual(before);
    expect(await shown(t, JANUARY)).toMatchObject({ salesCents: 0, refundsCents: 1000 });
  });

  it("the month of a refund is the store's own: 23:30 on the 31st in Toronto, already January in UTC", async () => {
    const t = harness();
    withCard(t);
    const refId = await charged(t);
    t.advance(Date.parse("2027-01-01T04:30:00.000Z") - t.now());
    await refund(t, refId, 300, "vendor_declined");
    t.advance(HOUR);
    await refund(t, refId, 500, "substitution_refused");
    expect((await shown(t, DECEMBER)).refundsCents).toBe(300);
    expect((await shown(t, JANUARY)).refundsCents).toBe(500);
  });

  it("sales less commission less refunds, as shown, is what the ledger holds for the store that month", async () => {
    const t = harness();
    withCard(t);
    await refund(t, await charged(t), 5182, "vendor_declined");
    await refund(t, await charged(t), 2591, "customer_cancelled");
    await charged(t);
    const s = await shown(t);
    expect(s.salesCents - s.commissionCents - s.refundsCents).toBe(5700);
    expect(5700).toBe(-t.db.balanceOf(PAYABLE));
  });

  it("... and for a store that collects tax, with the tax the statement shows", async () => {
    const t = harness();
    withCard(t);
    const taxed = { vendorCollectedTaxCents: 520 };
    await refund(t, await charged(t, taxed), 5702, "customer_cancelled");
    await refund(t, await charged(t, taxed), 1000, "vendor_declined");
    const s = await shown(t);
    expect(s).toMatchObject({ taxCollectedCents: 1040, refundsCents: 5320 });
    expect(s.salesCents + s.taxCollectedCents - s.commissionCents - s.refundsCents).toBe(
      -t.db.balanceOf(PAYABLE),
    );
  });
});
