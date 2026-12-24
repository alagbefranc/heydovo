import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { ProviderRefusal } from "../src/provider";
import { booked, COURIER, getQuote, key, meta, setup, START } from "./helpers";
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

  describe("a delivery we have not recorded", () => {
    const unknown = (id: string, data: Record<string, unknown>) => ({
      ...statusEvent(id, "pickup", { id: "del_unknown", ...data }),
      delivery_id: "del_unknown",
    });
    const reasons = (t: Setup) =>
      t.lines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => String(l["message"]).startsWith("webhook_unknown_delivery"))
        .map((l) => [l["message"], l["reason"]]);

    it("booked for an order we have no booking of (CI's, another environment's): 200, dropped and logged", async () => {
      const t = setup();
      await booked(t);
      expect((await post(t, unknown("evt_1", { external_id: uuidv7() }))).status).toBe(200);
      // We send our order id, a UUID: anything else there was never ours, and never reaches the database.
      expect((await post(t, unknown("evt_2", { external_id: "Table 4" }))).status).toBe(200);
      expect(reasons(t)).toEqual([
        ["webhook_unknown_delivery_dropped", "not_ours"],
        ["webhook_unknown_delivery_dropped", "not_ours"],
      ]);
      expect(t.memory.state.providerEvents).toHaveLength(0);
      expect(t.memory.state.deliveries[0]?.status).toBe("created");
      expect(t.lines.join("\n")).not.toContain("Table 4");
    });

    it("landing while `book` still waits for Uber's answer: 503, and Uber's next send is applied", async () => {
      const t = setup();
      const q = await getQuote(t);
      const orderId = uuidv7();
      const event = {
        ...statusEvent("evt_1", "pickup", { external_id: orderId, courier: { name: "Jordan S" } }),
      };
      let early: number | undefined;
      t.uber.control.create = async () => {
        early = (await post(t, event)).status;
        return { providerDeliveryId: "del_fake1", status: "created", feeCents: 812 };
      };
      await t.h.book(
        { orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      );
      expect(early).toBe(503);
      expect(reasons(t)).toEqual([["webhook_unknown_delivery", "booking"]]);
      expect((await post(t, event)).status).toBe(200);
      expect(t.memory.state.deliveries[0]).toMatchObject({
        status: "assigned",
        courierFirstName: "Jordan",
      });
      expect(types(t)).toEqual(["delivery.created", "delivery.assigned"]);
    });

    it("of an order whose booking Uber refused: 200, an error for staff unless it is cancelled", async () => {
      const t = setup();
      t.uber.control.create = new ProviderRefusal("rejected");
      const q = await getQuote(t);
      const orderId = uuidv7();
      await expect(
        t.h.book(
          { orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect((await post(t, unknown("evt_1", { external_id: orderId }))).status).toBe(200);
      const cancelled = { ...unknown("evt_2", { external_id: orderId }), status: "canceled" };
      expect((await post(t, cancelled)).status).toBe(200);
      expect(
        t.lines
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((l) => l["message"] === "webhook_unknown_delivery_dropped")
          .map((l) => [l["level"], l["reason"]]),
      ).toEqual([
        ["error", "refused_booking"],
        ["warn", "refused_booking"],
      ]);
      expect(t.lines.join("\n")).not.toContain(orderId);
    });

    it("another delivery for an order that has its own (a return trip, a second courier): 200, an error for staff", async () => {
      const t = setup();
      const out = await booked(t);
      const levels = () =>
        t.lines
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((l) => l["reason"] === "other_delivery")
          .map((l) => [l["level"], l["message"], l["providerDeliveryId"]]);
      expect((await post(t, unknown("evt_1", { external_id: out.orderId }))).status).toBe(200);
      // With Uber's own id, so staff can find it there.
      expect(levels()).toEqual([["error", "webhook_unknown_delivery_dropped", "del_unknown"]]);
      // Cancelled (as our own cancel of a second courier reports it): nobody is coming.
      const cancelled = {
        ...unknown("evt_2", { external_id: out.orderId }),
        status: "canceled",
      };
      expect((await post(t, cancelled)).status).toBe(200);
      expect(levels()[1]).toEqual(["warn", "webhook_unknown_delivery_dropped", undefined]);
      expect(t.memory.state.deliveries[0]?.status).toBe("created");
      expect(types(t)).toEqual(["delivery.created"]);
      expect(t.lines.join("\n")).not.toContain(out.orderId);
    });

    it("recorded between our two looks: 503, so Uber's next send finds it", async () => {
      const t = setup();
      const out = await booked(t);
      const real = t.deps.store;
      let hidden = true;
      t.deps.store = {
        tx: (work, access) =>
          real.tx(
            (tx) =>
              work({
                ...tx,
                deliveryByProviderId: (provider, id) =>
                  hidden ? Promise.resolve(undefined) : tx.deliveryByProviderId(provider, id),
              }),
            access,
          ),
      };
      const event = statusEvent("evt_1", "pickup", { external_id: out.orderId });
      expect((await post(t, event)).status).toBe(503);
      hidden = false;
      expect((await post(t, event)).status).toBe(200);
      expect(t.memory.state.deliveries[0]?.status).toBe("assigned");
    });

    it("carrying no order id we could look up: 503 as before, and the log says so", async () => {
      const t = setup();
      for (const [i, data] of [{}, { external_id: "" }, { external_id: 7 }].entries()) {
        expect((await post(t, unknown(`evt_${String(i)}`, data))).status).toBe(503);
      }
      expect(reasons(t)).toEqual(Array(3).fill(["webhook_unknown_delivery", "no_order_id"]));
    });

    it("a stranger's answer is the same for a delivery we have, one we do not, and nonsense", async () => {
      const t = setup();
      const out = await booked(t);
      t.control.verified = false;
      const store = t.deps.store;
      t.deps.store = { tx: () => Promise.reject(new Error("the database was asked")) };
      const answers = [];
      for (const body of [
        statusEvent("evt_1", "pickup", { external_id: out.orderId }),
        unknown("evt_2", { external_id: out.orderId }),
        unknown("evt_3", { external_id: uuidv7() }),
        "not json",
      ]) {
        const response = await post(t, body);
        answers.push([response.status, await response.text(), [...response.headers]]);
      }
      t.deps.store = store;
      expect(answers).toEqual(Array(4).fill([401, "", []]));
    });
  });

  it("details we cannot read never lose the status itself", async () => {
    const t = setup();
    await booked(t);
    const odd = {
      courier: { name: null },
      tracking_url: null,
      dropoff_eta: 7,
      external_id: { a: 1 },
    };
    expect((await post(t, statusEvent("evt_1", "pickup", odd))).status).toBe(200);
    expect(t.memory.state.deliveries[0]?.status).toBe("assigned");
    const none = { ...statusEvent("evt_2", "delivered"), data: null };
    expect((await post(t, none)).status).toBe(200);
    expect(t.memory.state.deliveries[0]?.status).toBe("delivered");
  });

  it("a signed status we cannot read is refused (400, never sent again) and logged, without its content", async () => {
    const t = setup();
    for (const body of [
      "not json",
      { kind: "event.delivery_status", id: "evt_secret" },
      { ...statusEvent("evt_secret", "pickup"), delivery_id: "no spaces allowed" },
    ]) {
      t.lines.length = 0;
      expect((await post(t, body)).status).toBe(400);
      expect(t.lines.map((l) => JSON.parse(l) as unknown)).toEqual([
        expect.objectContaining({ level: "error", message: "webhook_unreadable" }),
      ]);
      expect(t.lines.join("")).not.toMatch(/evt_secret|spaces/);
    }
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
