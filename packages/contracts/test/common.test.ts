import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  ActionCode,
  Actor,
  Address,
  ApprovalId,
  Cents,
  CorrelationId,
  COURIER_TRACKING_HOSTS,
  E164,
  Envelope,
  ErrorBody,
  ERROR_CODES,
  IdempotencyKey,
  isCourierTrackingUrl,
  IsoUtc,
  LinkToken,
  Money,
  OrderRef,
  ProductOrderRef,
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
    "ProductOrderRef",
    ProductOrderRef,
    ["D4821", "P5520", "P482100"],
    ["B4821", "4821", "X4821", "D48", "D4821000", "d4821", "D4821\n"],
  ],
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

/**
 * Spellings a WHATWG parser turns into the listed host (percent-encoding, IDNA mapping, an
 * ideographic full stop, a soft hyphen, a backslash read as a path): only the literal checks refuse
 * them. On the listed host so they keep testing something (they were on www.ubereats.com until it
 * left the list; review M2 of the 2026-12-07 change).
 */
const DISGUISED = [
  "https://direct-order.%75ber.com/",
  "https://direct-order.uber.c%E2%84%B4m/",
  "https://%EF%BD%84irect-order.uber.com/",
  "https://direct-order.uber%E3%80%82com/",
  "https://direct-order.uber.com%C2%AD/",
  "https://direct-order.uber.com\\@evil.com/x",
];

describe("courier tracking hosts (D-153): only exact listed hosts over https", () => {
  it("lists only the exact host staging's Uber Direct deliveries carry (not Uber Eats: D-153 amendment)", () => {
    expect([...COURIER_TRACKING_HOSTS]).toEqual(["direct-order.uber.com"]);
  });

  it.each([
    "https://direct-order.uber.com/orders/abc123?ps=1",
    "https://DIRECT-ORDER.UBER.COM/x",
    "https://direct-order.uber.com:443/x",
  ])("accepts %s", (url) => {
    expect(isCourierTrackingUrl(url)).toBe(true);
  });

  it.each([
    "http://direct-order.uber.com/x",
    "https://direct-order.uber.com.evil.com/x",
    "https://evil.com/direct-order.uber.com",
    "https://evil.com/?u=https://direct-order.uber.com",
    "https://user@direct-order.uber.com/x",
    "https://user:pw@direct-order.uber.com/x",
    "https://user@direct-order.uber.com@evil.com/x",
    "https://direct-order.uber.com@evil.com/x",
    "https://direct-order.uber.com:8443/x",
    "https://direct-order.uber.com./x",
    "https://evil-direct-order.uber.com/x",
    "https://order.uber.com/x",
    "https://uber.com/x",
    "https://ubereats.com/x",
    // Uber Eats is not Hey Dovo's courier (owner, 2026-12-07).
    "https://www.ubereats.com/orders/7b3c",
    "https://direct-order.ubеr.com/x", // Cyrillic е
    "https://xn--direct-order.ubr-6ve.com/x",
    " https://direct-order.uber.com/x",
    "https://direct-order.uber.com/x\n",
    "https://direct-\torder.uber.com/x",
    "//direct-order.uber.com/x",
    "direct-order.uber.com/x",
    "javascript:alert(1)//direct-order.uber.com",
    "data:text/html,https://direct-order.uber.com",
    "",
    `https://direct-order.uber.com/${"a".repeat(2048)}`,
    // Percent-encoded or IDNA-mapped hosts a parser would turn into a listed host (review M1).
    "https://direct%2Dorder.uber.com/x",
    ...DISGUISED,
    "https://direct-order.uber.com%E2%80%8B/",
    "https:////direct-order.uber.com/x",
    "https://@direct-order.uber.com/x",
    "https://:@direct-order.uber.com/x",
    "https://direct-order.uber.com:0443/x",
  ])("refuses %j", (url) => {
    expect(isCourierTrackingUrl(url)).toBe(false);
  });

  it.each(DISGUISED)("%j parses to the listed host, so it tests the literal checks", (url) => {
    expect(new URL(url).hostname).toBe("direct-order.uber.com");
  });

  it("refuses anything that is not a string", () => {
    for (const value of [undefined, null, 1, {}, new URL("https://direct-order.uber.com/x")])
      expect(isCourierTrackingUrl(value)).toBe(false);
  });

  it("is exported alone as @heydovo/contracts/tracking, from a file that imports nothing (a browser page bundles it)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports["./tracking"]).toBe("./src/common/tracking.ts");
    const source = readFileSync(new URL("../src/common/tracking.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*(import|export\s[^\n]*\sfrom)\b/m);
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });
});
