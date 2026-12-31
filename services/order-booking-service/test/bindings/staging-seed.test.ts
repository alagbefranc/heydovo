import { orderBookingMethods, vendorServiceEvents } from "@heydovo/contracts";
import { createRpcClient, parseEvent } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { hyperdriveConnect, withActor } from "../../src/db";
import { boundClients } from "../../src/index";
import { ADDRESS_ID, key, meta, must, USER } from "../helpers";

/**
 * The staging seed (scripts/staging-seed.py, D-139), written by scripts/check-staging-seed.py as
 * the services' own runtime roles (scripts/test-pg.sh), read the way the agent will on staging:
 * through this Worker's own bundle (its AgentApi door) and the real vendor-service,
 * catalogue-quotes-service and user-service Workers. The customer and the address are seed.sql's
 * (the seed makes no customer). The ids are the seed's fixed ones.
 */
const GROCER = "00000000-0000-7000-8000-5eed000000a1";
const BANANAS = "00000000-0000-7000-8000-5eed0000d001";
const DISH_SOAP = "00000000-0000-7000-8000-5eed0000d013";
const PLUMBER = "00000000-0000-7000-8000-5eed000000b1";
const LEAK_REPAIR = "00000000-0000-7000-8000-5eed0000c001";
const SANDBOX = (env as unknown as Record<string, unknown>)["UBER_SANDBOX"] === "1";

const agent = createRpcClient(
  orderBookingMethods,
  (env as unknown as Record<string, unknown>)["AGENT_DOOR"] as never,
  {
    caller: "agent-orchestrator",
    methods: ["createDraft", "createBookingDraft"],
    sleep: () => Promise.resolve(),
  },
);

const grocerDraft = (fulfilment: "pickup" | "delivery") =>
  agent.createDraft(
    {
      userId: USER,
      vendorId: GROCER,
      items: [
        { productId: BANANAS, qty: 2 },
        { productId: DISH_SOAP, qty: 1 },
      ],
      fulfilment,
      ...(fulfilment === "delivery" ? { addressId: ADDRESS_ID } : {}),
      idempotencyKey: key("seed-draft"),
    },
    meta(),
  );

describe("the staging seed, read through the real services", () => {
  it("createDraft prices a pickup at the sample grocer from its seeded products", async () => {
    const d = await grocerDraft("pickup");
    // Bananas zero-rated (grocery); the dish soap (general) and the $2.50 fee at Ontario's 13%.
    expect(d.totals).toEqual({
      itemsSubtotalCents: 797,
      itemsTaxCents: 52,
      feesTaxCents: 33,
      taxCents: 85,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      totalCents: 1132,
    });
    expect(d.vendorName).toBe("Sample Corner Grocer");
  });

  it.skipIf(!SANDBOX)(
    "createDraft quotes a delivery from the sample grocer (Uber's Test app)",
    async () => {
      const d = await grocerDraft("delivery");
      expect(d.totals.deliveryFeeCents).toBeGreaterThan(0);
    },
  );

  it("createBookingDraft prices the sample plumber's call-out in one of its seeded slots", async () => {
    const from = new Date();
    const { slots } = await boundClients(env).vendors.getAvailability(
      {
        vendorId: PLUMBER,
        range: {
          from: from.toISOString(),
          to: new Date(from.getTime() + 14 * 86_400_000).toISOString(),
        },
      },
      meta(),
    );
    // Six 2-hour slots a day for 14 days, less those already started today.
    expect(slots.length).toBeGreaterThanOrEqual(60);
    // The last one: never a slot that starts while the test runs.
    const slot = must(slots.at(-1));
    const d = await agent.createBookingDraft(
      {
        userId: USER,
        vendorId: PLUMBER,
        serviceId: LEAK_REPAIR,
        slotStart: slot.startsAt,
        slotEnd: slot.endsAt,
        emergency: false,
        addressId: ADDRESS_ID,
        idempotencyKey: key("seed-booking"),
      },
      meta(),
    );
    expect(d).toMatchObject({
      status: "SUMMARY_SHOWN",
      vendorName: "Sample Plumbing Co.",
      serviceName: "Leak repair",
      calloutFeeCents: 8900,
      totals: { itemsSubtotalCents: 8900, itemsTaxCents: 1157, totalCents: 10340 },
    });
    const emergency = await agent.createBookingDraft(
      {
        userId: USER,
        vendorId: PLUMBER,
        serviceId: LEAK_REPAIR,
        slotStart: slot.startsAt,
        slotEnd: slot.endsAt,
        emergency: true,
        addressId: ADDRESS_ID,
        idempotencyKey: key("seed-booking"),
      },
      meta(),
    );
    expect(emergency.calloutFeeCents).toBe(14900);
  });

  it("the owner part's event keeps vendor-service's contract, so auth-security takes it (D-258)", async () => {
    const [row, ...others] = await withActor(
      hyperdriveConnect((env as unknown as Record<string, unknown>)["VENDOR_DB"] as Hyperdrive),
      { kind: "system" },
      async (db) =>
        (
          await db.query(
            `select envelope from vendors.outbox
             where type = 'vendor.updated' and envelope->'data'->>'vendorId' = $1`,
            [GROCER],
          )
        ).rows as { envelope: unknown }[],
      "write",
    );
    expect(others).toEqual([]);
    const parsed = parseEvent(vendorServiceEvents["vendor.updated"], must(row).envelope);
    expect(parsed).toMatchObject({
      ok: true,
      event: {
        data: { vendorId: GROCER, status: "approved", staff: [{ role: "owner", active: true }] },
      },
    });
  });
});
