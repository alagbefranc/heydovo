import { describe, expect, it } from "vitest";

import {
  confirmed,
  key,
  meta,
  MINUTE,
  OTHER_LOCATION,
  PALM,
  PLANTAIN,
  preparing,
  ready,
  refusal,
  setup,
  staff,
  STAFF_A,
  STAFF_B,
  YAM,
  must,
} from "./helpers";

describe("one state, several doors (§17)", () => {
  it("two staff at once through different doors: the first wins, the second is told who and how", async () => {
    const t = setup();
    const d = await confirmed(t);
    const [a, b] = await Promise.allSettled([
      t.h.accept({ ref: d.ref, actor: staff(STAFF_A, "portal"), idempotencyKey: key() }, meta()),
      t.h.accept({ ref: d.ref, actor: staff(STAFF_B, "sms"), idempotencyKey: key() }, meta()),
    ]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    const lost = (b as PromiseRejectedResult).reason as {
      code: string;
      details: Record<string, unknown>;
    };
    expect(lost.code).toBe("INVALID_TRANSITION");
    expect(lost.details).toMatchObject({ current: "PREPARING", ref: d.ref, via: "portal" });
    expect(t.events("order.accepted")).toHaveLength(1);
    expect(t.events("order.accepted")[0]?.actor).toEqual({
      kind: "vendor",
      id: STAFF_A,
      via: "portal",
    });
    const accepted = t.memory.state.statusEvents.find((e) => e.to === "ACCEPTED");
    expect(accepted).toMatchObject({ staffId: STAFF_A, via: "portal", actorKind: "vendor" });
  });

  it("an accept and a decline at once: one of them, never both", async () => {
    const t = setup();
    const d = await confirmed(t);
    await Promise.allSettled([
      t.h.decline(
        {
          ref: d.ref,
          reason: "too_busy",
          actor: staff(STAFF_B, "whatsapp"),
          idempotencyKey: key(),
        },
        meta(),
      ),
      t.h.accept({ ref: d.ref, actor: staff(STAFF_A, "portal"), idempotencyKey: key() }, meta()),
    ]);
    expect(t.order(d.draftId).status).toBe("DECLINED");
    expect(t.events("order.accepted")).toHaveLength(0);
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 3197 });
  });

  it("a reply after the accept timeout auto-cancels and says so", async () => {
    const t = setup();
    const d = await confirmed(t);
    t.advance(11 * MINUTE);
    const late = await refusal(
      t.h.accept({ ref: d.ref, actor: staff(STAFF_A, "sms"), idempotencyKey: key() }, meta()),
    );
    expect(late.code).toBe("INVALID_TRANSITION");
    expect(late.details).toMatchObject({ current: "AUTO_CANCELLED" });
    expect(t.order(d.draftId).status).toBe("AUTO_CANCELLED");
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 3197 });
    expect(t.events("order.cancelled")[0]?.data).toMatchObject({ by: "system", refundCents: 3197 });
  });

  it("the sweep auto-cancels an order nobody accepted, with a full release", async () => {
    const t = setup();
    const d = await confirmed(t);
    t.advance(11 * MINUTE);
    await t.h.runDue("00000000-0000-7000-8000-000000000099");
    expect(t.order(d.draftId).status).toBe("AUTO_CANCELLED");
    expect(t.order(d.draftId).settlements.every((s) => s.done)).toBe(true);
  });

  it("without a ref: the single pending order; with two, CONFLICT; none, NOT_FOUND", async () => {
    const t = setup();
    expect(
      (await refusal(t.h.accept({ actor: staff(), idempotencyKey: key() }, meta()))).code,
    ).toBe("NOT_FOUND");
    await confirmed(t);
    await confirmed(t);
    expect(
      (await refusal(t.h.accept({ actor: staff(), idempotencyKey: key() }, meta()))).code,
    ).toBe("CONFLICT");
  });

  it("another location's staff, and a vendor that is not approved, cannot act", async () => {
    const t = setup();
    const d = await confirmed(t);
    const elsewhere = { ...staff(), locationIds: [OTHER_LOCATION] };
    expect(
      (await refusal(t.h.accept({ ref: d.ref, actor: elsewhere, idempotencyKey: key() }, meta())))
        .code,
    ).toBe("NOT_FOUND");
    const paused = staff(STAFF_A, "portal", "paused");
    expect(
      (await refusal(t.h.accept({ ref: d.ref, actor: paused, idempotencyKey: key() }, meta())))
        .code,
    ).toBe("FORBIDDEN");
  });

  it("a retried accept with the same key answers the same, and moves nothing twice", async () => {
    const t = setup();
    const d = await confirmed(t);
    const input = { ref: d.ref, actor: staff(), idempotencyKey: key() };
    const a = await t.h.accept(input, meta());
    const b = await t.h.accept(input, meta());
    expect(b).toEqual(a);
    expect(t.events("order.accepted")).toHaveLength(1);
  });
});

describe("ready and the pickup code (§16, D-048)", () => {
  it("the pickup code leaves only in order.ready, and is stored only as a hash", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    expect(d.pickupCode).toMatch(/^[A-Z2-9]{6}$/);
    const code = must(d.pickupCode);
    const others = t.memory.state.events.filter((e) => e.type !== "order.ready");
    expect(JSON.stringify(others)).not.toContain(code);
    expect(JSON.stringify(t.memory.state.orders)).not.toContain(code);
    expect(JSON.stringify(t.memory.state.statusEvents)).not.toContain(code);
    expect(JSON.stringify([...t.memory.state.keyed.values()])).not.toContain(code);
    expect(t.lines.join("\n")).not.toContain(code);
    expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
  });

  it("the right code hands over and charges; it is single use", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    await t.h.verifyPickupCode(
      { ref: d.ref, pickupCode: d.pickupCode, actor: staff(STAFF_B, "sms"), idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("COMPLETED");
    expect(t.order(d.draftId).pickupCodeHash).toBeUndefined();
    expect(t.calls(t.fakes.wallet, "capture")[0]).toMatchObject({
      splits: {
        itemsSubtotalCents: 1997,
        commissionBps: 500,
        commissionCents: 100,
        serviceFeeCents: 250,
        deliveryFeeShownCents: 0,
      },
    });
    expect(t.events("order.collected")).toHaveLength(1);
    expect(t.events("order.completed")).toHaveLength(1);
    const again = await refusal(
      t.h.verifyPickupCode(
        { ref: d.ref, pickupCode: d.pickupCode, actor: staff(), idempotencyKey: key() },
        meta(),
      ),
    );
    expect(again.code).toBe("INVALID_TRANSITION");
  });

  it("five wrong codes turn hand-over by text off for that order; the portal still works", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    const wrong = d.pickupCode === "ABC234" ? "ABC235" : "ABC234";
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push(
        (
          await refusal(
            t.h.verifyPickupCode(
              {
                ref: d.ref,
                pickupCode: wrong,
                actor: staff(STAFF_A, "sms"),
                idempotencyKey: key(),
              },
              meta(),
            ),
          )
        ).code,
      );
    }
    expect(codes).toEqual([
      "PICKUP_CODE_INCORRECT",
      "PICKUP_CODE_INCORRECT",
      "PICKUP_CODE_INCORRECT",
      "PICKUP_CODE_INCORRECT",
      "PICKUP_CODE_LOCKED",
      "PICKUP_CODE_LOCKED",
    ]);
    expect(
      (
        await refusal(
          t.h.verifyPickupCode(
            {
              ref: d.ref,
              pickupCode: d.pickupCode,
              actor: staff(STAFF_A, "whatsapp"),
              idempotencyKey: key(),
            },
            meta(),
          ),
        )
      ).code,
    ).toBe("PICKUP_CODE_LOCKED");
    await t.h.verifyPickupCode(
      {
        ref: d.ref,
        pickupCode: d.pickupCode,
        actor: staff(STAFF_A, "portal"),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("COMPLETED");
  });

  it("ready on a delivery order by plain SMS is refused: it comes through the one-tap link (D-074)", async () => {
    const t = setup();
    const d = await preparing(t);
    expect(
      (
        await refusal(
          t.h.markReady(
            { ref: d.ref, actor: staff(STAFF_A, "sms"), idempotencyKey: key() },
            meta(),
          ),
        )
      ).code,
    ).toBe("FORBIDDEN");
    await t.h.markReady(
      { ref: d.ref, actor: staff(STAFF_A, "link"), idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("READY");
    expect(t.events("order.ready")[0]?.data).not.toHaveProperty("pickupCode");
  });
});

describe("substitutions (D-059)", () => {
  it("no substitute: the item is removed and its amount and tax released", async () => {
    const t = setup();
    const d = await preparing(t);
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
    expect(order.lines.find((l) => l.productId === PLANTAIN)?.status).toBe("refunded");
    expect(order.totals.totalCents).toBe(3197 - 199 - 24);
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 223 });
    expect(t.events("order.item_refunded")[0]?.data).toMatchObject({
      items: [{ productId: PLANTAIN, refundCents: 223 }],
    });
  });

  it("a substitute is offered to the customer; out of stock is refused", async () => {
    const t = setup();
    const d = await preparing(t);
    await t.h.proposeSubstitution(
      {
        ref: d.ref,
        productId: PALM,
        substituteProductId: YAM,
        actor: staff(),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.events("order.substitution_proposed")[0]?.data).toMatchObject({
      items: [{ productId: PALM, substitute: { productId: YAM, unitPriceCents: 1250, qty: 2 } }],
    });
    expect(t.order(d.draftId).totals.totalCents).toBe(3197);
    t.control.products.set(YAM, { ...must(t.control.products.get(YAM)), inStock: false });
    expect(
      (
        await refusal(
          t.h.proposeSubstitution(
            {
              ref: d.ref,
              productId: PALM,
              substituteProductId: YAM,
              actor: staff(),
              idempotencyKey: key(),
            },
            meta(),
          ),
        )
      ).code,
    ).toBe("OUT_OF_STOCK");
  });
});

describe("listVendorOrders (D-028, D-047)", () => {
  it("own location only, newest first, paged; a paused vendor still reads; an applicant cannot", async () => {
    const t = setup();
    const a = await confirmed(t);
    t.advance(1000);
    const b = await confirmed(t);
    await t.h.accept({ ref: b.ref, actor: staff(), idempotencyKey: key() }, meta());
    const first = (await t.h.listVendorOrders({ actor: staff(), page: { limit: 1 } }, meta())) as {
      items: { ref: string; lastAction?: unknown }[];
      nextCursor?: string;
    };
    expect(first.items.map((i) => i.ref)).toEqual([b.ref]);
    expect(first.items[0]?.lastAction).toMatchObject({ status: "PREPARING", via: "portal" });
    const second = (await t.h.listVendorOrders(
      { actor: staff(STAFF_A, "portal", "paused"), page: { limit: 1, cursor: first.nextCursor } },
      meta(),
    )) as { items: { ref: string }[] };
    expect(second.items.map((i) => i.ref)).toEqual([a.ref]);
    expect(JSON.stringify(first)).not.toMatch(/\+1\d{10}/);
    expect(
      (
        await refusal(
          t.h.listVendorOrders({ actor: staff(STAFF_A, "portal", "applied"), page: {} }, meta()),
        )
      ).code,
    ).toBe("FORBIDDEN");
    const elsewhere = { ...staff(), locationIds: [OTHER_LOCATION] };
    expect(
      ((await t.h.listVendorOrders({ actor: elsewhere, page: {} }, meta())) as { items: unknown[] })
        .items,
    ).toEqual([]);
  });
});
