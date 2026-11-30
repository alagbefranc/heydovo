import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  ActionCode,
  Actor,
  Address,
  ApprovalId,
  Cents,
  CorrelationId,
  E164,
  Envelope,
  ErrorBody,
  ERROR_CODES,
  IdempotencyKey,
  IsoUtc,
  LinkToken,
  Money,
  OrderRef,
  PickupCode,
  Pin,
  Point,
  PostalCode,
  PositiveCents,
  RpcMeta,
  SummaryHash,
  Totals,
  Uuid,
  VendorActor,
} from "../src";
import { id, sample } from "./fixtures";

const cases: [string, z.ZodType, unknown[], unknown[]][] = [
  ["Uuid (v7 only)", Uuid, [id(1)], ["3b241101-e2bb-4255-8caf-4136c566a962", "not-a-uuid", "", 5]],
  [
    "E164",
    E164,
    ["+14165550121", "+447911123456"],
    ["4165550121", "+0123456789", "+1 416 555 0121", "+1416555012a"],
  ],
  [
    "IsoUtc",
    IsoUtc,
    ["2026-11-29T15:42:00Z", "2026-11-29T15:42:00.123Z"],
    ["2026-11-29T15:42:00+02:00", "2026-11-29", "yesterday"],
  ],
  ["CorrelationId", CorrelationId, [id(9), "3b241101-e2bb-4255-8caf-4136c566a962"], ["abc", ""]],
  [
    "IdempotencyKey",
    IdempotencyKey,
    ["order-D4821-confirm-1", id(3)],
    ["short", "has space in it", "x".repeat(129)],
  ],
  ["Cents", Cents, [0, 250, 3564], [-1, 2.5, "250", 1_000_000_001]],
  ["PositiveCents", PositiveCents, [1, 5000], [0, -5, 1.5]],
  [
    "Money",
    Money,
    [{ amountCents: 250, currency: "CAD" }],
    [
      { amountCents: 250, currency: "USD" },
      { amountCents: 2.5, currency: "CAD" },
      { amountCents: 250 },
    ],
  ],
  ["OrderRef", OrderRef, ["D4821", "P5520", "B482100"], ["4821", "X4821", "D48", "d4821"]],
  [
    "PickupCode",
    PickupCode,
    ["K7P2QX", "2KXQPM"],
    ["K7P2Q", "K7P2Q0", "K7P2QI", "K7P2QL", "k7p2qx", "THANKS", "234567"],
  ],
  [
    "ActionCode",
    ActionCode,
    ["4F9", "7K3", "R2D", "A2B", "AB2"],
    ["4F", "4F90", "4O9", "410", "YES", "THE", "OUI", "5PM", "2KG", "45M", "9CX", "777"],
  ],
  [
    "SummaryHash",
    SummaryHash,
    [sample.summaryHash],
    ["9F86", sample.summaryHash.toUpperCase(), sample.summaryHash.slice(1)],
  ],
  [
    "LinkToken",
    LinkToken,
    [sample.linkToken],
    ["short", `${sample.linkToken}x`, sample.linkToken.replace("A", "+")],
  ],
  ["ApprovalId", ApprovalId, [sample.approvalId], ["short", id(1)]],
  ["Pin", Pin, ["4821", "482193"], ["482", "4821937", "48a1", 4821]],
  ["PostalCode", PostalCode, ["M5C 1S6", "K1A 0B1"], ["M5C1S6", "m5c 1s6", "D5C 1S6", "12345"]],
  ["Point", Point, [sample.point], [{ lat: 91, lng: 0 }, { lat: 0, lng: 181 }, { lat: 43.65 }]],
  [
    "Address",
    Address,
    [sample.address, { ...sample.address, line2: "Unit 4", point: sample.point }],
    [
      { ...sample.address, country: "US" },
      { ...sample.address, province: "XX" },
      { ...sample.address, buzzer: "1250" },
    ],
  ],
  [
    "Actor",
    Actor,
    [
      { kind: "system" },
      { kind: "vendor", id: id(4), via: "sms" },
      { kind: "staff", id: id(4), via: "admin_portal" },
    ],
    [{ kind: "robot" }, { kind: "vendor", via: "fax" }, { kind: "user", id: "me" }],
  ],
  [
    "VendorActor",
    VendorActor,
    [sample.vendorActor, { ...sample.vendorActor, via: "portal" }],
    [
      { kind: "vendor", via: "sms" },
      { ...sample.vendorActor, via: "voice" },
      { ...sample.vendorActor, kind: "staff" },
    ],
  ],
  [
    "Totals",
    Totals,
    [sample.totals],
    [
      { ...sample.totals, totalCents: 3565 },
      { ...sample.totals, taxCents: 100 },
      { ...sample.totals, serviceFeeCents: -250 },
    ],
  ],
  [
    "RpcMeta",
    RpcMeta,
    [{ correlationId: id(9) }],
    [{}, { correlationId: "x" }, { correlationId: id(9), userId: id(1) }],
  ],
  [
    "ErrorBody",
    ErrorBody,
    [
      { error: { code: "PIN_LOCKED", message: "Locked", requestId: "r1" } },
      {
        error: {
          code: "A_CODE_FROM_THE_FUTURE",
          message: "New",
          requestId: "r1",
          details: { a: 1 },
        },
      },
    ],
    [
      { error: { code: "pin_locked", message: "x", requestId: "r" } },
      { error: { code: "PIN_LOCKED" } },
      {},
    ],
  ],
];

describe.each(cases)("%s", (_name, schema, valid, invalid) => {
  it("accepts valid values", () => {
    for (const value of valid) expect(schema.safeParse(value).error?.issues).toBeUndefined();
  });
  it("rejects invalid values", () => {
    for (const value of invalid)
      expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
});

describe("the envelope", () => {
  const envelope = {
    id: id(1),
    type: "order.confirmed",
    version: 1,
    occurredAt: sample.time,
    correlationId: sample.correlationId,
    idempotencyKey: sample.idempotencyKey,
    actor: { kind: "vendor", id: sample.staffId, via: "whatsapp" },
    data: { orderId: sample.orderId },
  };

  it("accepts a well-formed event, with or without actor.via", () => {
    expect(Envelope.safeParse(envelope).success).toBe(true);
    expect(Envelope.safeParse({ ...envelope, actor: { kind: "system" } }).success).toBe(true);
  });

  it("drops a key it does not know instead of failing, so old consumers keep working", () => {
    const parsed = Envelope.parse({ ...envelope, addedLater: true });
    expect(parsed).not.toHaveProperty("addedLater");
  });

  it.each([
    ["a v4 id", { id: "3b241101-e2bb-4255-8caf-4136c566a962" }],
    ["a type that is not entity.past_tense", { type: "OrderConfirmed" }],
    ["version 0", { version: 0 }],
    ["a local time", { occurredAt: "2026-11-29T10:42:00-05:00" }],
    ["no correlationId", { correlationId: undefined }],
    ["no idempotencyKey", { idempotencyKey: undefined }],
    ["an unknown door", { actor: { kind: "vendor", via: "fax" } }],
    ["data that is not an object", { data: "text" }],
  ])("rejects %s", (_what, change) => {
    expect(Envelope.safeParse({ ...envelope, ...change }).success).toBe(false);
  });
});

describe("error codes", () => {
  it("are UPPER_SNAKE with a 4xx or 5xx status", () => {
    for (const [code, status] of Object.entries(ERROR_CODES)) {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]+$/);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });

  it("include every code docs/CONTRACTS.md names", () => {
    for (const code of [
      "INSUFFICIENT_FUNDS",
      "SUMMARY_CHANGED",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "PIN_RESET_HOLD",
      "LINK_EXPIRED",
      "VENDOR_CLOSED",
      "NOT_SERVED",
      "INVALID_TRANSITION",
    ]) {
      expect(ERROR_CODES).toHaveProperty(code);
    }
  });
});
