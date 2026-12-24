import { describe, expect, it } from "vitest";

import {
  ACTIVE_STATUSES,
  DONE_STATUSES,
  actionBody,
  actionPath,
  actionsFor,
  canAct,
  minutesLeft,
  money,
  ordersHref,
  pickupCodeOf,
  actionSlot,
  afterRefusal,
  readOrders,
  sortOrders,
  splitItems,
  tabOf,
  todayStats,
  type VendorOrder,
} from "../src/lib/orders";
import { ORDERS_TEXT, orderErrorText, orderStatusText } from "../src/lib/orders-i18n";

const ROW = {
  orderId: "0190c5a0-0000-7000-8000-000000000001",
  ref: "D4821",
  status: "CONFIRMED",
  fulfilment: "pickup",
  locationId: "0190c5a0-0000-7000-8000-0000000000a1",
  customerFirstName: "Ama",
  itemsSummary: "2 × Palm oil 1L, 1 × Puna yam",
  itemsSubtotalCents: 3048,
  createdAt: "2026-12-08T18:00:00.000Z",
  acceptDeadline: "2026-12-08T18:10:00.000Z",
};

const order = (over: Partial<VendorOrder> = {}): VendorOrder => {
  const read = readOrders({ items: [ROW] });
  if (read === undefined) throw new Error("fixture unreadable");
  const [first] = read.items;
  if (first === undefined) throw new Error("fixture empty");
  return { ...first, ...over };
};

describe("readOrders: listVendorOrders' answer, field by field", () => {
  it("reads a row: items, the first name only, cents, times", () => {
    const read = readOrders({ items: [ROW], nextCursor: "abc" });
    expect(read?.nextCursor).toBe("abc");
    expect(read?.items).toEqual([
      {
        orderId: ROW.orderId,
        ref: "D4821",
        status: "CONFIRMED",
        fulfilment: "pickup",
        firstName: "Ama",
        items: [
          { qty: 2, name: "Palm oil 1L" },
          { qty: 1, name: "Puna yam" },
        ],
        subtotalCents: 3048,
        createdAt: ROW.createdAt,
        acceptDeadline: ROW.acceptDeadline,
        readyAt: undefined,
        lastAction: undefined,
      },
    ]);
  });

  it("keeps who did the last thing and through which door", () => {
    const read = readOrders({
      items: [
        {
          ...ROW,
          status: "PREPARING",
          lastAction: { status: "PREPARING", via: "sms", at: "2026-12-08T18:02:00.000Z" },
        },
      ],
    });
    expect(read?.items[0]?.lastAction).toEqual({
      status: "PREPARING",
      via: "sms",
      at: "2026-12-08T18:02:00.000Z",
      byName: undefined,
    });
  });

  it("drops a row it cannot read rather than show a broken order, and never a phone number", () => {
    const read = readOrders({
      items: [
        { ...ROW, ref: "not a ref" },
        { ...ROW, status: "SOMETHING" },
        { ...ROW, itemsSubtotalCents: 12.5 },
        { ...ROW, orderId: ROW.orderId.replace("1", "2"), customerFirstName: "+14165550102" },
      ],
    });
    expect(read?.items).toHaveLength(1);
    expect(read?.items[0]?.firstName).toBeUndefined();
  });

  it("answers undefined for an answer that is not a page", () => {
    expect(readOrders(null)).toBeUndefined();
    expect(readOrders({ items: "x" })).toBeUndefined();
  });
});

describe("splitItems", () => {
  it("splits on the list's own separator only, so a comma in a name stays", () => {
    expect(splitItems("1 × Rice, long grain, 3 × Okra")).toEqual([
      { qty: 1, name: "Rice, long grain" },
      { qty: 3, name: "Okra" },
    ]);
  });
  it("keeps a part it cannot read as one item", () => {
    expect(splitItems("Mystery box")).toEqual([{ qty: 1, name: "Mystery box" }]);
  });
});

describe("the tabs: New, In progress, Ready, Done", () => {
  it("puts each status a vendor sees in one tab, and hides what never reached the store", () => {
    expect(tabOf("CONFIRMED")).toBe("new");
    expect(tabOf("ACCEPTED")).toBe("progress");
    expect(tabOf("PREPARING")).toBe("progress");
    for (const s of ["READY", "COURIER_ASSIGNED", "READY_FOR_PICKUP"] as const) {
      expect(tabOf(s)).toBe("ready");
    }
    for (const s of DONE_STATUSES) expect(tabOf(s)).toBe("done");
    for (const s of ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT", "EXPIRED", "FAILED"] as const) {
      expect(tabOf(s)).toBeUndefined();
    }
  });
  it("asks for at most 10 statuses per list call (the contract's limit)", () => {
    expect(ACTIVE_STATUSES.length).toBeLessThanOrEqual(10);
    expect(DONE_STATUSES.length).toBeLessThanOrEqual(10);
  });
});

describe("actionsFor: the vendor actions the contracts route, by state", () => {
  it("a new order: accept, then decline", () => {
    expect(actionsFor(order(), true)).toEqual(["accept", "decline"]);
  });
  it("preparing: mark ready, pickup or delivery", () => {
    expect(actionsFor(order({ status: "PREPARING" }), true)).toEqual(["ready"]);
    expect(actionsFor(order({ status: "PREPARING", fulfilment: "delivery" }), true)).toEqual([
      "ready",
    ]);
    // markReady takes PREPARING only; accept passes ACCEPTED in the same transaction.
    expect(actionsFor(order({ status: "ACCEPTED" }), true)).toEqual([]);
  });
  it("waiting at the counter: hand over with the customer's code", () => {
    expect(actionsFor(order({ status: "READY_FOR_PICKUP" }), true)).toEqual(["handOver"]);
  });
  it("a courier's leg and every finished order: nothing to do here", () => {
    for (const s of ["READY", "COURIER_ASSIGNED", ...DONE_STATUSES] as const) {
      expect(actionsFor(order({ status: s }), true)).toEqual([]);
    }
  });
  it("a store that may not write (paused or closed by Hey Dovo): read only", () => {
    expect(actionsFor(order(), false)).toEqual([]);
  });
  it("only an approved store acts (D-040, D-047)", () => {
    expect(canAct("approved")).toBe(true);
    for (const s of ["paused", "closed", "under_review", "applied", "rejected"] as const) {
      expect(canAct(s)).toBe(false);
    }
  });
});

describe("actionBody: what the page sends (the gateway adds the actor)", () => {
  it("names the order and carries the idempotency key, never an actor or a vendor", () => {
    expect(actionBody("accept", "D4821", "k-1")).toEqual({ ref: "D4821", idempotencyKey: "k-1" });
    expect(actionBody("ready", "D4821", "k-2")).toEqual({ ref: "D4821", idempotencyKey: "k-2" });
  });
  it("decline carries the reason from the contract's short list", () => {
    expect(actionBody("decline", "D4821", "k-3", { reason: "too_busy" })).toEqual({
      ref: "D4821",
      reason: "too_busy",
      idempotencyKey: "k-3",
    });
  });
  it("hand-over carries the code", () => {
    expect(actionBody("handOver", "D4821", "k-4", { pickupCode: "K7P2QX" })).toEqual({
      ref: "D4821",
      pickupCode: "K7P2QX",
      idempotencyKey: "k-4",
    });
  });
  it("each action has its route", () => {
    expect(actionPath("accept")).toBe("/api/order-booking-service/accept");
    expect(actionPath("decline")).toBe("/api/order-booking-service/decline");
    expect(actionPath("ready")).toBe("/api/order-booking-service/markReady");
    expect(actionPath("handOver")).toBe("/api/order-booking-service/verifyPickupCode");
  });
});

describe("pickupCodeOf: forgiving input, the contract's alphabet", () => {
  it("takes lower case, spaces and dashes", () => {
    expect(pickupCodeOf(" k7p-2qx ")).toBe("K7P2QX");
  });
  it("refuses what can never be a code", () => {
    for (const bad of ["", "K7P2Q", "K7P2QXX", "KKKKKK", "222222", "K7P2Q1", "K7P2QO"]) {
      expect(pickupCodeOf(bad)).toBeUndefined();
    }
  });
});

describe("money and time", () => {
  it("shows integer cents as CAD in each language", () => {
    expect(money(3048, "en")).toBe("$30.48");
    // Nothing taken is "$0.00", never "-$0.00".
    expect(money(-0, "en")).toBe("$0.00");
    expect(money(-6423, "en")).toBe("-$64.23");
    expect(money(3048, "fr").replace(/\s/g, " ")).toBe("30,48 $");
  });
  it("counts whole minutes left to accept, never below zero", () => {
    const now = Date.parse("2026-12-08T18:03:30.000Z");
    expect(minutesLeft("2026-12-08T18:10:00.000Z", now)).toBe(7);
    expect(minutesLeft("2026-12-08T18:00:00.000Z", now)).toBe(0);
  });
  it("puts the new order with the least time first, then the newest", () => {
    const a = order({ orderId: "a", acceptDeadline: "2026-12-08T18:20:00.000Z" });
    const b = order({ orderId: "b", acceptDeadline: "2026-12-08T18:05:00.000Z" });
    const c = order({ orderId: "c", status: "PREPARING", createdAt: "2026-12-08T17:00:00.000Z" });
    const d = order({ orderId: "d", status: "PREPARING", createdAt: "2026-12-08T17:30:00.000Z" });
    expect(sortOrders([c, a, d, b]).map((o) => o.orderId)).toEqual(["b", "a", "d", "c"]);
  });
});

describe("the words", () => {
  it("has every key in both languages", () => {
    expect(Object.keys(ORDERS_TEXT.fr).sort()).toEqual(Object.keys(ORDERS_TEXT.en).sort());
  });
  it("names every status a vendor can see, in both languages", () => {
    for (const s of [...ACTIVE_STATUSES, ...DONE_STATUSES]) {
      expect(orderStatusText("en", s)).not.toBe(s);
      expect(orderStatusText("fr", s)).not.toBe(s);
    }
  });
  it("says what happened when someone else got there first, and never shows a raw code", () => {
    expect(orderErrorText("en", "INVALID_TRANSITION")).toMatch(/already/i);
    expect(orderErrorText("en", "PICKUP_CODE_INCORRECT")).toMatch(/code/i);
    expect(orderErrorText("en", "SOMETHING_NEW")).not.toContain("SOMETHING_NEW");
  });
});

describe("ordersHref: the Orders menu item turns on", () => {
  it("for a store or kitchen that may read its orders (approved, paused, closed)", () => {
    for (const s of ["approved", "paused", "closed"] as const) {
      expect(ordersHref("en", { status: s, menu: "navOrders" }, true)).toBe("/en/orders");
    }
    expect(ordersHref("fr", { status: "approved", menu: "navOrders" }, true)).toBe("/fr/orders");
  });
  it("not before approval, not for a niche whose page is Jobs or Calendar, not with no store", () => {
    for (const s of ["applied", "under_review", "rejected"] as const) {
      expect(ordersHref("en", { status: s, menu: "navOrders" }, true)).toBeUndefined();
    }
    expect(ordersHref("en", { status: "approved", menu: "navJobs" }, true)).toBeUndefined();
    expect(ordersHref("en", { status: "approved", menu: "navCalendar" }, true)).toBeUndefined();
    expect(ordersHref("en", { status: undefined, menu: "navOrders" }, true)).toBeUndefined();
  });
});

describe("ordersHref: behind its flag, and a store whose niche is not known", () => {
  it("stays off while the flag is off (D-198: until order-booking routes the portal)", () => {
    expect(ordersHref("en", { status: "approved", menu: "navOrders" }, false)).toBeUndefined();
  });
  it("a product store with no niche on this device still gets Orders; a service store does not", () => {
    expect(ordersHref("en", { status: "approved", menu: undefined, kind: "product" }, true)).toBe(
      "/en/orders",
    );
    expect(
      ordersHref("en", { status: "approved", menu: undefined, kind: "service" }, true),
    ).toBeUndefined();
  });
});

describe("actionSlot: one idempotency key per request body", () => {
  it("is the same for a retry of the same request", () => {
    expect(actionSlot("accept", "D4821")).toBe(actionSlot("accept", "D4821"));
  });
  it("differs when the decline reason changes, so a new body never reuses a key", () => {
    expect(actionSlot("decline", "D4821", { reason: "too_busy" })).not.toBe(
      actionSlot("decline", "D4821", { reason: "other" }),
    );
  });
  it("differs by order and by action", () => {
    expect(actionSlot("accept", "D4821")).not.toBe(actionSlot("accept", "D4830"));
    expect(actionSlot("accept", "D4821")).not.toBe(actionSlot("ready", "D4821"));
  });
});

describe("afterRefusal: what the page does after a failed action", () => {
  it("unsure (no answer, or a server error): keep the key, check the order, never say nothing changed", () => {
    for (const status of [0, 500, 503]) {
      expect(afterRefusal(status, "UNAVAILABLE")).toEqual({
        keepKey: true,
        refresh: true,
        close: false,
        unsure: true,
      });
    }
  });
  it("the order moved on or left the list: drop the key, close and refresh", () => {
    for (const code of ["INVALID_TRANSITION", "NOT_FOUND", "IDEMPOTENCY_KEY_REUSED"]) {
      expect(afterRefusal(409, code)).toEqual({
        keepKey: false,
        refresh: true,
        close: true,
        unsure: false,
      });
    }
  });
  it("a refusal the person can fix (a wrong code): drop the key, stay in the dialog", () => {
    expect(afterRefusal(422, "PICKUP_CODE_INCORRECT")).toEqual({
      keepKey: false,
      refresh: false,
      close: false,
      unsure: false,
    });
  });
});

describe("the first name: never a phone number", () => {
  it("drops a name that reads as a phone number, spaced or dotted", () => {
    for (const name of ["4 1 6 5 5 5 0 1 0 2", "416.555.1234", "+1 (416) 555-0102"]) {
      const read = readOrders({ items: [{ ...ROW, customerFirstName: name }] });
      expect(read?.items[0]?.firstName, name).toBeUndefined();
    }
  });
  it("drops a name longer than 60 characters", () => {
    const read = readOrders({ items: [{ ...ROW, customerFirstName: "A".repeat(61) }] });
    expect(read?.items[0]?.firstName).toBeUndefined();
  });
});

describe("todayStats: the strip above the board (D-198, Shopify's orders home)", () => {
  const at = (iso: string, over: Partial<VendorOrder> = {}): VendorOrder =>
    order({ createdAt: iso, ...over });
  const now = Date.parse("2026-12-09T20:00:00.000Z");
  const morning = (): string => {
    const d = new Date(now);
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
  };
  it("counts today's orders, their items and their subtotal, in the device's day", () => {
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const stats = todayStats(
      [
        at(morning()),
        at(morning(), { subtotalCents: 1000, items: [{ qty: 4, name: "Garri" }] }),
        at(yesterday.toISOString()),
      ],
      now,
    );
    expect(stats).toEqual({ orders: 2, items: 3 + 4, salesCents: 3048 + 1000 });
  });
  it("leaves out orders that ended without a sale", () => {
    const stats = todayStats(
      (["DECLINED", "AUTO_CANCELLED", "CANCELLED", "UNCLAIMED"] as const).map((status) =>
        at(morning(), { status }),
      ),
      now,
    );
    expect(stats).toEqual({ orders: 0, items: 0, salesCents: 0 });
  });
});
