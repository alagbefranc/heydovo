import { describe, expect, it } from "vitest";

import { booked, key, meta, setup, START } from "./helpers";
import type { Setup } from "./helpers";

/** Uber Direct's delivery status webhook (event.delivery_status), as Uber posts it. */
const statusEvent = (id: string, status: string, data: Record<string, unknown> = {}) => ({
  kind: "event.delivery_status",
  id,
  delivery_id: "del_fake1",
  status,
  created: "2026-12-03T12:20:00Z",
  data: { id: "del_fake1", status, ...data },
});

const post = (t: Setup, body: unknown) =>
  t.h.webhook(
    new Request("https://delivery.test/webhooks/uber-direct", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

const types = (t: Setup) =>
  t.memory.state.events.map((e) => e.type).filter((type) => type !== "delivery.quoted");

describe("the Uber Direct webhook", () => {
  it("an unverified request is refused (401) and changes nothing", async () => {
    const t = setup();
    await booked(t);
    t.control.verified = false;
    expect((await post(t, statusEvent("evt_1", "pickup"))).status).toBe(401);
    expect(t.memory.state.deliveries[0]?.status).toBe("created");
    expect(t.memory.state.providerEvents).toHaveLength(0);
  });

  it("maps each status forward and publishes its event, the courier's first name only", async () => {
    const t = setup();
    const out = await booked(t);
    const courier = { courier: { name: "Jordan Smith", phone_number: "+12045550199" } };
    expect((await post(t, statusEvent("evt_1", "pickup", courier))).status).toBe(200);
    expect((await post(t, statusEvent("evt_2", "pickup_complete"))).status).toBe(200);
    expect((await post(t, statusEvent("evt_3", "dropoff"))).status).toBe(200);
    expect((await post(t, statusEvent("evt_4", "delivered"))).status).toBe(200);
    expect(types(t)).toEqual([
      "delivery.created",
      "delivery.assigned",
      "delivery.picked_up",
      "delivery.delivered",
    ]);
    expect(t.events("delivery.assigned")[0]?.data).toMatchObject({
      deliveryId: out.deliveryId,
      orderId: out.orderId,
      courierFirstName: "Jordan",
    });
    expect(JSON.stringify(t.memory.state)).not.toContain("5550199");
    expect(t.memory.state.deliveries[0]).toMatchObject({
      status: "delivered",
      courierFirstName: "Jordan",
    });
  });

  it("a redelivered event is applied once; a late one never moves the status back", async () => {
    const t = setup();
    await booked(t);
    await post(t, statusEvent("evt_2", "pickup_complete"));
    expect((await post(t, statusEvent("evt_2", "pickup_complete"))).status).toBe(200);
    expect((await post(t, statusEvent("evt_1", "pickup"))).status).toBe(200);
    expect(t.memory.state.deliveries[0]?.status).toBe("picked_up");
    expect(types(t)).toEqual(["delivery.created", "delivery.picked_up"]);
    await post(t, statusEvent("evt_9", "canceled"));
    await post(t, statusEvent("evt_10", "delivered"));
    expect(t.memory.state.deliveries[0]?.status).toBe("cancelled");
    expect(t.events("delivery.cancelled")[0]?.data).toMatchObject({
      reasonCode: "provider_cancelled",
    });
  });

  it("a returned delivery is delivery.failed with its reason", async () => {
    const t = setup();
    await booked(t);
    await post(t, statusEvent("evt_1", "returned"));
    expect(t.events("delivery.failed")[0]?.data).toMatchObject({ reasonCode: "returned" });
  });

  it("other kinds and unknown statuses are acknowledged and ignored; a delivery we do not know yet answers 503, so Uber retries (it retries only on a 5xx or a timeout)", async () => {
    const t = setup();
    await booked(t);
    expect((await post(t, { kind: "event.courier_update", id: "evt_c" })).status).toBe(200);
    expect((await post(t, statusEvent("evt_x", "something_new"))).status).toBe(200);
    const unknown = { ...statusEvent("evt_u", "pickup"), delivery_id: "del_unknown" };
    expect((await post(t, unknown)).status).toBe(503);
    expect(t.memory.state.providerEvents.map((e) => e.providerEventId)).toEqual(["evt_x"]);
    expect(t.memory.state.deliveries[0]?.status).toBe("created");
  });

  it("an unknown delivery's event older than 24 hours is acknowledged (200) and logged, never recorded", async () => {
    const t = setup();
    const old = {
      ...statusEvent("evt_old", "pickup"),
      delivery_id: "del_unknown",
      created: new Date(START - 24 * 3_600_000 - 1).toISOString(),
    };
    expect((await post(t, old)).status).toBe(200);
    const recent = { ...old, id: "evt_recent", created: new Date(START - 3_600_000).toISOString() };
    expect((await post(t, recent)).status).toBe(503);
    expect(t.memory.state.providerEvents).toHaveLength(0);
    expect(t.lines.join("\n")).toContain('"message":"webhook_unknown_delivery_dropped"');
  });

  it("a provider cancel landing during an order's cancel is reported once, as order_cancelled", async () => {
    const t = setup();
    const out = await booked(t);
    t.uber.control.cancel = async () => {
      expect((await post(t, statusEvent("evt_c", "canceled"))).status).toBe(200);
      return undefined;
    };
    expect(await t.h.cancel({ deliveryId: out.deliveryId, idempotencyKey: key() }, meta())).toEqual(
      { ok: true },
    );
    expect(t.events("delivery.cancelled").map((e) => e.data)).toEqual([
      expect.objectContaining({ deliveryId: out.deliveryId, reasonCode: "order_cancelled" }),
    ]);
  });

  it("a new courier (reassigned) replaces the name and is published again", async () => {
    const t = setup();
    await booked(t);
    await post(t, statusEvent("evt_1", "pickup", { courier: { name: "Jordan Smith" } }));
    await post(t, statusEvent("evt_2", "pickup", { courier: { name: "Sam Lee" } }));
    await post(t, statusEvent("evt_3", "pickup", { courier: { name: "Sam Lee" } }));
    expect(t.memory.state.deliveries[0]?.courierFirstName).toBe("Sam");
    expect(t.events("delivery.assigned").map((e) => e.data["courierFirstName"])).toEqual([
      "Jordan",
      "Sam",
    ]);
  });

  it("a body over 64 KiB is refused by its bytes, without a content-length too", async () => {
    const t = setup();
    const body = JSON.stringify({ kind: "x", pad: "\u00e9".repeat(40_000) }); // 80,000 bytes
    const request = new Request("https://delivery.test/webhooks/uber-direct", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }),
    });
    expect(request.headers.get("content-length")).toBeNull();
    expect((await t.h.webhook(request)).status).toBe(413);
  });

  it("a malformed or oversized body is refused (400)", async () => {
    const t = setup();
    expect((await post(t, "not json")).status).toBe(400);
    expect((await post(t, { kind: "event.delivery_status", id: "evt_1" })).status).toBe(400);
    expect((await post(t, "x".repeat(70 * 1024))).status).toBe(413);
  });
});
