import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { voidOnEvent } from "../src/vendor-actions";
import { LINK_BASE_URL, meta, NOW, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";

/**
 * Voiding (docs/ALGORITHMS.md §17): when a step ends by any door, every open action for that order
 * and step is voided, its one-tap links included (from `order.*` and `booking.*`); removing a
 * staff member or their number voids their open links. The pure handler the step 9 / 13 consumers
 * will call; no queue consumer is bound yet.
 */

const MIN = 60_000;
const PHONE = "+14165550167";
const VENDOR = "0193a1b2-c3d4-7e5f-8a6b-000000000001";
const LOCATION = "0193a1b2-c3d4-7e5f-8a6b-000000000002";
const STAFF = "0193a1b2-c3d4-7e5f-8a6b-000000000004";
const ORDER = "0193a1b2-c3d4-7e5f-8a6b-000000000006";
const OTHER_ORDER = "0193a1b2-c3d4-7e5f-8a6b-000000000007";
const BOOKING = "0193a1b2-c3d4-7e5f-8a6b-000000000008";
const OTHER_STAFF = "0193a1b2-c3d4-7e5f-8a6b-000000000009";

let keys = 0;
const nextKey = () => `void:key-${String(++keys).padStart(4, "0")}`;

async function deps(): Promise<TestDeps> {
  const d = await testDeps();
  d.store.vendorStaff.push({
    authUserId: uuidv7(),
    vendorId: VENDOR,
    staffId: STAFF,
    role: "owner",
    locationIds: [LOCATION],
  });
  d.store.vendorStatusCache.set(VENDOR, "approved");
  return d;
}

async function readyLink(d: TestDeps, orderId = ORDER, phoneE164 = PHONE): Promise<string> {
  const created = (await createHandlers(d).createVendorActionLink("order-booking-service")(
    {
      action: "ready",
      staffId: STAFF,
      vendorId: VENDOR,
      locationId: LOCATION,
      phoneE164,
      orderId,
      orderRef: "D4821",
      storeName: "Main St",
      locale: "en",
      idempotencyKey: nextKey(),
    },
    meta(),
  )) as { url: string };
  return created.url.slice(LINK_BASE_URL.length);
}

async function button(
  d: TestDeps,
  refType: string,
  refId: string,
  staffId = STAFF,
): Promise<string> {
  const issued = (await createHandlers(d).issueActionCode("agent-orchestrator")(
    {
      phoneE164: PHONE,
      staffId,
      actions: ["accept"],
      refType,
      refId,
      idempotencyKey: nextKey(),
    },
    meta(),
  )) as { buttonToken: string };
  return issued.buttonToken;
}

const use = (d: TestDeps, token: string) =>
  createHandlers(d).useVendorActionLink({ token }, meta());
const tap = (d: TestDeps, token: string) =>
  createHandlers(d).verifyActionCode(
    { phoneE164: PHONE, action: "accept", buttonToken: token },
    meta(),
  );

function envelope(type: string, data: Record<string, unknown>, occurredAt = NOW) {
  return {
    id: uuidv7(),
    type,
    version: 1,
    occurredAt: new Date(occurredAt).toISOString(),
    correlationId: uuidv7(),
    idempotencyKey: `event:${uuidv7()}`,
    actor: { kind: "vendor", id: STAFF, via: "sms" },
    data,
  };
}

describe("voidOnEvent", () => {
  it("an order event voids that order's open links and buttons issued before it, and nothing else", async () => {
    const d = await deps();
    const link = await readyLink(d);
    const other = await readyLink(d, OTHER_ORDER);
    const tapToken = await button(d, "order", ORDER);
    d.clock.advance(MIN);
    const event = envelope("order.ready", {
      orderId: ORDER,
      ref: "D4821",
      readyAt: new Date(NOW).toISOString(),
      fulfilment: "delivery",
    });
    // A link issued after the event (the clock moved on) is not the step that ended. (Another
    // phone: a fresh link to the same phone would void the first one by itself, §17's re-prompt.)
    const later = await readyLink(d, ORDER, "+14165550199");
    await expect(voidOnEvent(d, event)).resolves.toEqual({ links: 1, records: 1 });
    await expect(use(d, link)).rejects.toMatchObject({ code: "LINK_USED" });
    await expect(tap(d, tapToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
    await expect(use(d, other)).resolves.toBeDefined();
    await expect(use(d, later)).resolves.toBeDefined();
  });

  it("a booking event voids that booking's buttons", async () => {
    const d = await deps();
    const tapToken = await button(d, "booking", BOOKING);
    const event = envelope(
      "booking.cancelled",
      {
        bookingId: BOOKING,
        ref: "B1234",
        by: "user",
        reason: "changed plans",
        refundCents: 0,
        late: false,
      },
      NOW + MIN,
    );
    await expect(voidOnEvent(d, event)).resolves.toEqual({ links: 0, records: 1 });
    await expect(tap(d, tapToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
  });

  const staffChange = (active: boolean, phoneVerified: boolean, staffId = STAFF) =>
    envelope("vendor.updated", {
      vendorId: VENDOR,
      kind: "product",
      status: "approved",
      changedFields: ["staff"],
      staff: [{ staffId, authUserId: uuidv7(), role: "manager", active, phoneVerified }],
    });

  it("a staff member removed (or their number) voids their open links and buttons", async () => {
    const d = await deps();
    const link = await readyLink(d);
    const tapToken = await button(d, "order", ORDER);
    await expect(voidOnEvent(d, staffChange(true, false))).resolves.toEqual({
      links: 1,
      records: 1,
    });
    await expect(use(d, link)).rejects.toMatchObject({ code: "LINK_USED" });
    await expect(tap(d, tapToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
  });

  it("any staff change for that member voids their links and buttons; other members keep theirs", async () => {
    const d = await deps();
    const link = await readyLink(d);
    const tapToken = await button(d, "order", ORDER);
    const othersToken = await button(d, "order", OTHER_ORDER, OTHER_STAFF);
    // A role change: still active, number still verified.
    await expect(voidOnEvent(d, staffChange(true, true))).resolves.toEqual({
      links: 1,
      records: 1,
    });
    await expect(use(d, link)).rejects.toMatchObject({ code: "LINK_USED" });
    await expect(tap(d, tapToken)).rejects.toMatchObject({ code: "CODE_INCORRECT" });
    await expect(tap(d, othersToken)).resolves.toBeDefined();
  });

  it("ignores an event it does not consume, and refuses one that breaks its contract", async () => {
    const d = await deps();
    const link = await readyLink(d);
    await expect(
      voidOnEvent(d, envelope("order.draft_created", { orderId: ORDER })),
    ).resolves.toEqual({ links: 0, records: 0 });
    await expect(voidOnEvent(d, envelope("order.ready", { orderId: "x" }))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    // A type that names an inherited property of the registry is not an event: ignored.
    for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      await expect(voidOnEvent(d, envelope(type, {})), type).resolves.toEqual({
        links: 0,
        records: 0,
      });
    }
    await expect(use(d, link)).resolves.toBeDefined();
  });
});
