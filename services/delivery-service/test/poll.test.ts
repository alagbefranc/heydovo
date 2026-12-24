import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { POLL_LIMIT, POLL_WINDOW_MS } from "../src/poll";
import { ProviderRefusal } from "../src/provider";
import type { ProviderDelivery } from "../src/provider";
import { booked, MINUTE, START } from "./helpers";
import { setup as baseSetup } from "./helpers";
import type { Setup } from "./helpers";

/**
 * D-151 item 2: on staging the minute job asks Uber for each unfinished delivery and applies the
 * answer through the webhook's own path (mapping, forward-only, dedupe, one event per move).
 */

const setup = () => {
  const t = baseSetup();
  t.deps.pollDeliveries = true;
  return t;
};

const atUber = (status: ProviderDelivery["status"], extra: Partial<ProviderDelivery> = {}) => ({
  providerDeliveryId: "del_fake1",
  status,
  feeCents: 812,
  ...extra,
});

const types = (t: Setup) =>
  t.memory.state.events.map((e) => e.type).filter((type) => type !== "delivery.quoted");

const post = (t: Setup, id: string, status: string) =>
  t.h.webhook(
    new Request("https://delivery.test/webhooks/uber-direct", {
      method: "POST",
      body: JSON.stringify({
        kind: "event.delivery_status",
        id,
        delivery_id: "del_fake1",
        status,
        created: "2026-12-03T12:20:00Z",
        data: { id: "del_fake1", status },
      }),
    }),
  );

describe("the staging poller (D-151)", () => {
  it("moves a delivery forward from Uber's answer and publishes each move once", async () => {
    const t = setup();
    const out = await booked(t);
    t.uber.control.get = atUber("assigned", {
      courierFirstName: "Robo",
      etaAt: new Date(START + 40 * 60_000),
      trackingUrl: "https://direct-order.uber.com/orders/polled",
    });
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toEqual(["del_fake1"]);
    expect(t.memory.state.deliveries[0]).toMatchObject({
      status: "assigned",
      courierFirstName: "Robo",
      trackingUrl: "https://direct-order.uber.com/orders/polled",
    });
    expect(t.events("delivery.assigned")[0]?.data).toMatchObject({
      deliveryId: out.deliveryId,
      orderId: out.orderId,
      courierFirstName: "Robo",
    });
    // The same answer next minute: nothing new.
    await t.h.runMinutely(uuidv7());
    t.uber.control.get = atUber("picked_up");
    await t.h.runMinutely(uuidv7());
    t.uber.control.get = atUber("delivered");
    await t.h.runMinutely(uuidv7());
    expect(types(t)).toEqual([
      "delivery.created",
      "delivery.assigned",
      "delivery.picked_up",
      "delivery.delivered",
    ]);
    // Finished: never asked again.
    const asked = t.uber.calls.get.length;
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toHaveLength(asked);
  });

  it("the webhook and the poll reporting the same move publish it once, whichever lands first", async () => {
    const t = setup();
    await booked(t);
    expect((await post(t, "evt_1", "pickup_complete")).status).toBe(200);
    t.uber.control.get = atUber("picked_up");
    await t.h.runMinutely(uuidv7());
    t.uber.control.get = atUber("delivered");
    await t.h.runMinutely(uuidv7());
    expect((await post(t, "evt_2", "delivered")).status).toBe(200);
    expect(types(t)).toEqual(["delivery.created", "delivery.picked_up", "delivery.delivered"]);
  });

  it("never moves a delivery back (Uber's answer older than a webhook) and never changes an ended one", async () => {
    const t = setup();
    await booked(t);
    await post(t, "evt_1", "pickup_complete");
    t.uber.control.get = atUber("assigned");
    await t.h.runMinutely(uuidv7());
    expect(t.memory.state.deliveries[0]?.status).toBe("picked_up");
    await post(t, "evt_2", "canceled");
    t.uber.control.get = atUber("delivered");
    await t.h.runMinutely(uuidv7());
    expect(t.memory.state.deliveries[0]?.status).toBe("cancelled");
    expect(types(t)).toEqual(["delivery.created", "delivery.picked_up", "delivery.cancelled"]);
  });

  it("a stale poll answer never puts back an earlier courier (reassignment is the webhook's)", async () => {
    const t = setup();
    await booked(t);
    const assigned = (id: string, name: string) =>
      t.h.webhook(
        new Request("https://delivery.test/webhooks/uber-direct", {
          method: "POST",
          body: JSON.stringify({
            kind: "event.delivery_status",
            id,
            delivery_id: "del_fake1",
            status: "pickup",
            data: { id: "del_fake1", status: "pickup", courier: { name } },
          }),
        }),
      );
    await assigned("evt_1", "Avery One");
    await assigned("evt_2", "Blake Two");
    // Read from Uber before the reassignment landed: still the first courier.
    t.uber.control.get = atUber("assigned", { courierFirstName: "Avery" });
    await t.h.runMinutely(uuidv7());
    expect(t.memory.state.deliveries[0]?.courierFirstName).toBe("Blake");
    expect(t.events("delivery.assigned").map((e) => e.data["courierFirstName"])).toEqual([
      "Avery",
      "Blake",
    ]);
  });

  it("a cancel at Uber is reported with the same reasons as the webhook's", async () => {
    const t = setup();
    await booked(t);
    t.uber.control.get = atUber("cancelled");
    await t.h.runMinutely(uuidv7());
    expect(t.events("delivery.cancelled")[0]?.data).toMatchObject({
      reasonCode: "provider_cancelled",
    });
  });

  it("is off unless turned on (production and local)", async () => {
    const t = baseSetup();
    await booked(t);
    t.uber.control.get = atUber("assigned");
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toHaveLength(0);
    expect(t.memory.state.deliveries[0]?.status).toBe("created");
  });

  it("asks only for unfinished deliveries booked within the window, at most POLL_LIMIT a run", async () => {
    const t = setup();
    for (let i = 0; i < POLL_LIMIT + 5; i += 1) {
      t.uber.control.create = atUber("created", { providerDeliveryId: `del_${String(i)}` });
      await booked(t);
    }
    const [first] = t.memory.state.deliveries;
    if (first === undefined) throw new Error("no delivery");
    // One too old: not asked.
    first.createdAt = new Date(START - POLL_WINDOW_MS - 1);
    t.uber.control.get = atUber("created");
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toHaveLength(POLL_LIMIT);
    expect(t.uber.calls.get).not.toContain("del_0");
  });

  it("stops the run when Uber cannot be asked (breaker open, rate limited); one failure does not stop the rest", async () => {
    const t = setup();
    for (const id of ["del_a", "del_b", "del_c"]) {
      t.uber.control.create = atUber("created", { providerDeliveryId: id });
      await booked(t);
    }
    let n = 0;
    t.uber.control.get = () => {
      n += 1;
      return n === 1
        ? Promise.reject(new Error("timed out"))
        : Promise.resolve(atUber("assigned", { providerDeliveryId: "del_b" }));
    };
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toEqual(["del_a", "del_b", "del_c"]);
    t.uber.calls.get.length = 0;
    t.uber.control.get = new ProviderRefusal("not_sent");
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toHaveLength(1);
    const logged = t.lines.join("\n");
    expect(logged).toContain('"message":"deliveries_polled"');
    expect(logged).not.toContain("del_");
  });

  /** `count` deliveries booked at Uber, each with its own id there, that never move again. */
  const stuck = async (t: Setup, count: number, prefix = "del_stuck") => {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = `${prefix}${String(i)}`;
      ids.push(id);
      t.uber.control.create = atUber("created", { providerDeliveryId: id });
      await booked(t);
    }
    return ids;
  };
  /** A minute's run, `times` times. */
  const minutes = async (t: Setup, times: number) => {
    for (let i = 0; i < times; i += 1) {
      t.advance(MINUTE);
      await t.h.runMinutely(uuidv7());
    }
  };

  it("deliveries that never move do not hold back the others: each is asked once per round", async () => {
    const t = setup();
    const rounds = 3;
    const old = await stuck(t, POLL_LIMIT * (rounds - 1) + 1);
    t.advance(MINUTE);
    const [late] = await stuck(t, 1, "del_late");
    t.uber.control.get = () => {
      const id = t.uber.calls.get.at(-1) ?? "";
      return Promise.resolve(
        atUber(id === late ? "assigned" : "created", { providerDeliveryId: id }),
      );
    };
    await minutes(t, rounds);
    // Everyone had a turn, nobody a second one before the rest had theirs.
    expect(t.uber.calls.get.slice(0, old.length + 1).sort()).toEqual([...old, late].sort());
    const row = t.memory.state.deliveries.find((d) => d.providerDeliveryId === late);
    expect(row?.status).toBe("assigned");
  });

  it("deliveries Uber cannot answer for (an error, another delivery's answer) go to the back too", async () => {
    for (const answer of [new Error("timed out"), atUber("created", { providerDeliveryId: "x" })]) {
      const t = setup();
      const all = await stuck(t, POLL_LIMIT * 2);
      t.uber.control.get = answer;
      await minutes(t, 2);
      expect([...t.uber.calls.get].sort()).toEqual([...all].sort());
    }
  });

  it("when Uber cannot be asked at all, a run asks once and the next run starts with another delivery", async () => {
    const t = setup();
    const all = await stuck(t, 3);
    t.uber.control.get = new ProviderRefusal("not_sent");
    await minutes(t, 3);
    expect([...t.uber.calls.get].sort()).toEqual([...all].sort());
  });

  it("never asks Uber more than POLL_LIMIT times a run, 14,400 a day, half of what its test app allows", async () => {
    // Uber's test app: 200 requests in 10 minutes for the whole app, quotes and bookings included.
    expect(POLL_LIMIT * 10).toBeLessThanOrEqual(200 / 2);
    expect(POLL_LIMIT * 24 * 60).toBe(14_400);
    const t = setup();
    await stuck(t, POLL_LIMIT * 4);
    t.uber.control.get = () =>
      Promise.resolve(atUber("created", { providerDeliveryId: t.uber.calls.get.at(-1) ?? "" }));
    await minutes(t, 30);
    expect(t.uber.calls.get).toHaveLength(POLL_LIMIT * 30);
    // Past the window nothing is asked again.
    t.advance(POLL_WINDOW_MS);
    t.uber.calls.get.length = 0;
    await minutes(t, 2);
    expect(t.uber.calls.get).toHaveLength(0);
  });

  it("a delivery changed since the run listed it (the webhook, another run) is left for its next turn", async () => {
    const t = setup();
    await stuck(t, 2, "del_");
    t.uber.control.get = async () => {
      // While Uber answers for the first, the second is picked up (its webhook).
      const other = t.memory.state.deliveries[1];
      if (other === undefined) throw new Error("no delivery");
      other.status = "picked_up";
      other.updatedAt = new Date(other.updatedAt.getTime() + 2 * MINUTE);
      return Promise.resolve(atUber("created", { providerDeliveryId: "del_0" }));
    };
    await minutes(t, 1);
    expect(t.uber.calls.get).toEqual(["del_0"]);
    expect(t.memory.state.deliveries[1]?.status).toBe("picked_up");
  });

  it("two runs that listed a delivery in the millisecond it was booked still ask for it once", async () => {
    const t = setup();
    await booked(t);
    t.uber.control.get = atUber("created");
    const listed = await t.deps.store.tx((tx) => tx.deliveriesToPoll(new Date(0), POLL_LIMIT));
    const real = t.deps.store;
    t.deps.store = {
      tx: (work, access) =>
        real.tx((tx) => work({ ...tx, deliveriesToPoll: () => Promise.resolve(listed) }), access),
    };
    await t.h.runMinutely(uuidv7());
    await t.h.runMinutely(uuidv7());
    expect(t.uber.calls.get).toHaveLength(1);
  });

  it("taking a turn changes nothing else on the delivery", async () => {
    const t = setup();
    await booked(t);
    const before = structuredClone(t.memory.state.deliveries[0]);
    t.uber.control.get = atUber("created");
    await minutes(t, 1);
    expect(t.memory.state.deliveries[0]).toEqual({
      ...before,
      updatedAt: new Date(START + MINUTE),
    });
    expect(types(t)).toEqual(["delivery.created"]);
  });

  it("still runs when the retention work fails", async () => {
    const t = setup();
    await booked(t);
    const tx = t.deps.store.tx.bind(t.deps.store);
    let calls = 0;
    t.deps.store = {
      tx: (work, access) => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("db down")) : tx(work, access);
      },
    };
    t.uber.control.get = atUber("assigned");
    await expect(t.h.runMinutely(uuidv7())).rejects.toThrow("db down");
    expect(t.memory.state.deliveries[0]?.status).toBe("assigned");
  });
});
