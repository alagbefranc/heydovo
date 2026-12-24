import { describe, expect, it } from "vitest";

import {
  deliveryServiceMethods,
  ERROR_CODES,
  EVENTS,
  MCP_DOORS,
  type MethodDef,
  orderBookingMethods,
  PERSON_DECIDED_REFUNDS,
  RefundReasonKind,
  render,
  SYSTEM_REFUNDS,
  TEMPLATE_TODO,
  TEMPLATES,
  walletPaymentsMethods,
} from "../src";
import { sample } from "./fixtures/sample";
import { schemaVocabulary } from "./support/describe-schema";

/**
 * No courier can be had for a ready order (the owner, 2026-12-24, D-241): the customer is offered
 * pickup or a cancellation with a full refund; with no answer, 2 more hours of looking, then the
 * order is cancelled, everything goes back and Hey Dovo pays the store.
 */
describe("delivery.no_courier", () => {
  const def = EVENTS["delivery.no_courier"];
  const data = {
    orderId: sample.orderId,
    ref: sample.orderRef,
    userId: sample.userId,
    pickupRefundCents: 734,
    cancelRefundCents: 3447,
    replyBy: sample.later,
  };

  it("comes from order-booking alone, and only the agent, which asks the customer, takes it", () => {
    expect(def.producers).toEqual(["order-booking-service"]);
    expect(def.consumers).toEqual(["agent-orchestrator"]);
  });

  it("carries what the customer's message needs and nothing else: no address, no phone", () => {
    const { fields, named } = schemaVocabulary(def.data);
    expect([...fields].sort()).toEqual(Object.keys(data).sort());
    for (const type of ["E164", "Address"]) expect(named.has(type), type).toBe(false);
    // An unknown field is dropped, never passed on.
    expect(def.data.parse({ ...data, phoneE164: sample.phone })).toEqual(data);
  });
});

describe("the message that offers pickup or a full refund", () => {
  const def = TEMPLATES["delivery.no_courier"];
  const vars = {
    ref: sample.orderRef,
    vendorName: "Mama's Market",
    pickupRefundCents: 734,
    cancelRefundCents: 3447,
    hoursLeft: 2,
  };

  it("says the two choices, the amounts and what happens with no answer, in English and French", () => {
    expect(render(def, "en", vars).text).toBe(
      "Order D4821 from Mama's Market is ready, but we can't find a driver. You can pick it up at the store and get $7.34 back for the delivery, or we can cancel it and refund you in full, $34.47. If I don't hear from you, we'll keep looking for 2 more hours, then cancel it with the full refund. Which would you like?",
    );
    expect(render(def, "fr", vars).text).toBe(
      "La commande D4821 de Mama's Market est prête, mais nous ne trouvons pas de livreur. Vous pouvez passer la chercher au commerce et récupérer 7,34\u00a0$ pour la livraison, ou nous pouvons l'annuler et vous rembourser au complet, 34,47\u00a0$. Sans réponse de votre part, nous chercherons encore pendant 2 heures, puis nous l'annulerons avec le remboursement complet. Que préférez-vous?",
    );
  });

  it("less than an hour left promises no hour", () => {
    expect(def.vars.safeParse({ ...vars, hoursLeft: 0 }).success).toBe(true);
    expect(render(def, "en", { ...vars, hoursLeft: 0 }).text).toContain(
      "we'll keep looking a little longer, then cancel it",
    );
    expect(render(def, "fr", { ...vars, hoursLeft: 0 }).text).toContain(
      "nous chercherons encore un peu, puis nous l'annulerons",
    );
  });

  it("one hour left reads as one, and an amount of nothing is left out", () => {
    const last = { ...vars, hoursLeft: 1, pickupRefundCents: 0, cancelRefundCents: 0 };
    const en = render(def, "en", last).text;
    expect(en).toContain("for 1 more hour, then");
    expect(en).not.toContain("$");
    const fr = render(def, "fr", last).text;
    expect(fr).toContain("encore pendant 1 heure, puis");
    expect(fr).not.toContain("$");
  });

  it("has the two choices as buttons, and is off the list of texts to write", () => {
    expect(render(def, "en", vars).rich?.buttons).toEqual([
      { kind: "pickup", label: "Pick it up" },
      { kind: "cancel", label: "Cancel order" },
    ]);
    expect(TEMPLATE_TODO.map((todo) => todo.key)).not.toContain("delivery.pickup_offer");
  });
});

describe("the money when no courier can be had", () => {
  it("is a refund decided by policy, never one a person must approve", () => {
    // Two reasons, as over the cap has: the cancellation's refund is told in the cancellation's own
    // text, the pickup's in a text of its own, and `refund.issued` carries only the reason.
    for (const reason of ["no_courier", "no_courier_pickup"] as const) {
      expect(RefundReasonKind.options).toContain(reason);
      expect(SYSTEM_REFUNDS).toContain(reason);
      expect(PERSON_DECIDED_REFUNDS).not.toContain(reason);
    }
  });

  it("every reason is either the system's or a person's, never both or neither", () => {
    expect([...SYSTEM_REFUNDS, ...PERSON_DECIDED_REFUNDS].sort()).toEqual(
      [...RefundReasonKind.options].sort(),
    );
  });

  it("the store is paid for the prepared items, as for an over-cap cancel", () => {
    const { input } = walletPaymentsMethods.compensateVendor;
    const pay = {
      refType: "order",
      refId: sample.orderId,
      vendorId: sample.vendorId,
      amountCents: 2547,
      idempotencyKey: sample.idempotencyKey,
    };
    for (const reasonKind of ["over_cap_cancel", "no_courier"])
      expect(input.safeParse({ ...pay, reasonKind }).success, reasonKind).toBe(true);
    for (const reasonKind of ["no_courier_pickup", "delivery_failed", "goodwill", undefined])
      expect(input.safeParse({ ...pay, reasonKind }).success, String(reasonKind)).toBe(false);
  });
});

describe("Uber refused this request", () => {
  it("has a code of its own on `book`, apart from an outage and from no coverage", () => {
    expect(ERROR_CODES.COURIER_REFUSED).toBe(422);
    expect(deliveryServiceMethods.book.errors).toEqual(
      expect.arrayContaining(["COURIER_REFUSED", "NO_COVERAGE", "UNAVAILABLE"]),
    );
  });
});

describe("staff's cancel when no courier can be had", () => {
  const { cancel } = orderBookingMethods;
  const staff = {
    refId: sample.orderId,
    by: "staff",
    reason: "No courier in this area tonight",
    confirm: true,
    idempotencyKey: sample.idempotencyKey,
  };

  it("is optional: every cancel sent today still reads the same", () => {
    expect(cancel.input.parse(staff)).toEqual(staff);
  });

  it("is staff's alone, and has the one value", () => {
    expect(cancel.input.safeParse({ ...staff, cause: "no_courier" }).success).toBe(true);
    for (const by of ["user", "vendor", "system"])
      expect(cancel.input.safeParse({ ...staff, by, cause: "no_courier" }).success, by).toBe(false);
    expect(cancel.input.safeParse({ ...staff, cause: "over_cap" }).success).toBe(false);
  });

  it("Meta Muse's cancel has no such field", () => {
    const door = MCP_DOORS["order-booking-service"].cancel as MethodDef;
    expect([...schemaVocabulary(door.input).fields]).not.toContain("cause");
  });
});

describe("the customer's answer", () => {
  it("reaches order-booking through the choice that exists, pickup or cancel", () => {
    const { chooseOverCapOption } = orderBookingMethods;
    expect(chooseOverCapOption.callers).toEqual(["agent-orchestrator"]);
    expect(chooseOverCapOption.input.shape.choice.options).toEqual(["pickup", "cancel"]);
    expect(chooseOverCapOption.note).toContain("delivery.no_courier");
  });
});
