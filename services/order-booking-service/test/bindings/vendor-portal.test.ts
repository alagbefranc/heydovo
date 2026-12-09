import { orderBookingMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { uuidv7 } from "../../src/lib/ids";
import type { OrderRow } from "../../src/store";
import { key, meta, must, refusal } from "../helpers";
import { order } from "../pg/rows";

/**
 * The vendor portal's door (D-199): this Worker's own bundle reached through its `VendorPortalApi`,
 * as api-gateway's ORDER_BOOKING_VENDOR_PORTAL binding reaches it, with the actor the gateway
 * supplies from a vendor session (services/api-gateway src/supplied.ts: `via: "portal"`), on the
 * real store (Postgres through Hyperdrive as svc_orders_app, RLS on). The orders are written as
 * `system`, as the confirmation would leave them, each store and location made up for this file.
 */
const doors = env as unknown as Record<string, unknown>;
const portal = createRpcClient(orderBookingMethods, doors["VENDOR_DOOR"] as never, {
  caller: "api-gateway",
  methods: ["listVendorOrders", "listVendorBookings", "accept"],
  sleep: () => Promise.resolve(),
});
const store = postgresStore(hyperdriveConnect(env.HYPERDRIVE));

const vendorActor = (
  vendorId: string,
  role: "owner" | "manager" | "staff",
  locationIds: string[],
) => ({
  kind: "vendor" as const,
  id: uuidv7(),
  vendorId,
  role,
  locationIds,
  vendorStatus: "approved" as const,
  via: "portal" as const,
});

async function confirmedAt(vendorId: string, locationId: string): Promise<OrderRow> {
  const row = order({
    vendorId,
    locationId,
    status: "CONFIRMED",
    acceptDeadline: new Date(Date.now() + 60 * 60_000),
  });
  await store.tx({ kind: "system" }, (tx) => tx.insertOrder(row), "write");
  return row;
}

const refs = (out: { items: { ref: string }[] }) => out.items.map((i) => i.ref).sort();

describe("VendorPortalApi through the binding (D-199, real store)", () => {
  it("an owner made with no locationIds sees and acts on every location of its own store only", async () => {
    const store1 = uuidv7();
    const [a, b] = [uuidv7(), uuidv7()];
    const one = await confirmedAt(store1, a);
    const two = await confirmedAt(store1, b);
    const elsewhere = await confirmedAt(uuidv7(), uuidv7());
    const owner = vendorActor(store1, "owner", []);

    const listed = await portal.listVendorOrders({ actor: owner, page: {} }, meta());
    expect(refs(listed)).toEqual([one.ref, two.ref].sort());
    expect(refs(listed)).not.toContain(elsewhere.ref);
    expect(
      refs(await portal.listVendorOrders({ actor: owner, locationId: b, page: {} }, meta())),
    ).toEqual([two.ref]);

    // A write through the same door, at a location not in its (empty) list.
    const accepted = await portal.accept(
      { ref: two.ref, actor: owner, idempotencyKey: key("accept") },
      meta(),
    );
    expect(accepted).toMatchObject({ ref: two.ref, status: "PREPARING" });
    expect(must(await store.tx({ kind: "system" }, (tx) => tx.order(two.id))).status).toBe(
      "PREPARING",
    );
    // Another store's order, by its ref: not found, untouched.
    expect(
      (
        await refusal(
          portal.accept({ ref: elsewhere.ref, actor: owner, idempotencyKey: key() }, meta()),
        )
      ).code,
    ).toBe("NOT_FOUND");
  });

  it("a manager limited to one location sees only that one", async () => {
    const store1 = uuidv7();
    const [a, b] = [uuidv7(), uuidv7()];
    const one = await confirmedAt(store1, a);
    const two = await confirmedAt(store1, b);
    const manager = vendorActor(store1, "manager", [a]);
    expect(refs(await portal.listVendorOrders({ actor: manager, page: {} }, meta()))).toEqual([
      one.ref,
    ]);
    expect(
      (await refusal(portal.listVendorOrders({ actor: manager, locationId: b, page: {} }, meta())))
        .code,
    ).toBe("FORBIDDEN");
    expect(
      (
        await refusal(
          portal.accept({ ref: two.ref, actor: manager, idempotencyKey: key() }, meta()),
        )
      ).code,
    ).toBe("NOT_FOUND");
  });

  it("another store's owner sees nothing", async () => {
    const store1 = uuidv7();
    const location = uuidv7();
    await confirmedAt(store1, location);
    const stranger = vendorActor(uuidv7(), "owner", []);
    expect((await portal.listVendorOrders({ actor: stranger, page: {} }, meta())).items).toEqual(
      [],
    );
    expect(
      (await portal.listVendorOrders({ actor: stranger, locationId: location, page: {} }, meta()))
        .items,
    ).toEqual([]);
  });

  it("refuses a customer, the agent, staff and a vendor by text", async () => {
    const store1 = uuidv7();
    await confirmedAt(store1, uuidv7());
    const raw = doors["VENDOR_DOOR"] as {
      listVendorOrders: (i: unknown, m: unknown) => Promise<unknown>;
    };
    for (const actor of [
      { kind: "user", id: uuidv7(), via: "sms" },
      { kind: "agent", service: "agent-orchestrator" },
      { kind: "staff", id: uuidv7(), role: "owner", via: "admin_portal" },
      { ...vendorActor(store1, "owner", []), via: "sms" },
    ]) {
      // Workers RPC keeps the error's own `code` (packages/sdk CLAUDE.md).
      const error = await refusal(raw.listVendorOrders({ actor, page: {} }, meta()));
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(JSON.stringify(error)).not.toContain(store1);
    }
  });

  it("listVendorBookings answers UNAVAILABLE (not built), never a row", async () => {
    expect(
      (
        await refusal(
          portal.listVendorBookings(
            { actor: vendorActor(uuidv7(), "owner", []), page: {} },
            meta(),
          ),
        )
      ).code,
    ).toBe("UNAVAILABLE");
  });
});
