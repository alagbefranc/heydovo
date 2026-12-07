import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { booked, setup } from "./helpers";
import type { Setup } from "./helpers";

/**
 * D-153: a courier tracking URL is kept only on a listed courier host (isCourierTrackingUrl);
 * any other is dropped (not stored, not published) and only its host is logged.
 */

const FOREIGN = "https://evil.example/track?session=s3cr3t-value";
const LISTED = "https://direct-order.uber.com/orders/abc";

const post = (t: Setup, id: string, status: string, trackingUrl: string) =>
  t.h.webhook(
    new Request("https://delivery.test/webhooks/uber-direct", {
      method: "POST",
      body: JSON.stringify({
        kind: "event.delivery_status",
        id,
        delivery_id: "del_fake1",
        status,
        created: "2026-12-03T12:20:00Z",
        data: { id: "del_fake1", status, tracking_url: trackingUrl },
      }),
    }),
  );

const droppedLogs = (t: Setup) => t.lines.filter((l) => l.includes("tracking_url_dropped"));

function expectHostOnlyLogged(t: Setup) {
  expect(droppedLogs(t).length).toBeGreaterThan(0);
  expect(droppedLogs(t).join("\n")).toContain('"host":"evil.example"');
  expect(t.lines.join("\n")).not.toContain("s3cr3t");
  expect(t.lines.join("\n")).not.toContain("/track");
}

describe("courier tracking URLs (D-153)", () => {
  it("a booking whose tracking URL is on another host stores and publishes none", async () => {
    const t = setup();
    t.uber.control.create = {
      providerDeliveryId: "del_fake1",
      status: "created",
      feeCents: 812,
      trackingUrl: FOREIGN,
    };
    const out = await booked(t);
    expect(out.trackingUrl).toBeUndefined();
    expect(t.memory.state.deliveries[0]?.trackingUrl).toBeUndefined();
    expect(t.events("delivery.created")[0]?.data).not.toHaveProperty("trackingUrl");
    expect(JSON.stringify(t.memory.state)).not.toContain("evil.example");
    expectHostOnlyLogged(t);
  });

  it("a webhook's foreign tracking URL is never stored or published; a listed one is", async () => {
    const t = setup();
    await booked(t);
    expect((await post(t, "evt_1", "pickup", FOREIGN)).status).toBe(200);
    expect(t.memory.state.deliveries[0]).toMatchObject({
      status: "assigned",
      trackingUrl: "https://direct-order.uber.com/orders/fake",
    });
    expect(JSON.stringify(t.memory.state)).not.toContain("evil.example");
    expectHostOnlyLogged(t);
    expect((await post(t, "evt_2", "pickup_complete", LISTED)).status).toBe(200);
    expect(t.memory.state.deliveries[0]?.trackingUrl).toBe(LISTED);
    expect(t.events("delivery.picked_up")[0]?.data).toMatchObject({ trackingUrl: LISTED });
  });

  it("the staging poll drops a foreign tracking URL the same way", async () => {
    const t = setup();
    t.deps.pollDeliveries = true;
    t.uber.control.create = {
      providerDeliveryId: "del_fake1",
      status: "created",
      feeCents: 812,
    };
    await booked(t);
    t.uber.control.get = {
      providerDeliveryId: "del_fake1",
      status: "assigned",
      feeCents: 812,
      trackingUrl: FOREIGN,
    };
    await t.h.runMinutely(uuidv7());
    expect(t.memory.state.deliveries[0]).toMatchObject({ status: "assigned" });
    expect(t.memory.state.deliveries[0]?.trackingUrl).toBeUndefined();
    expect(t.events("delivery.assigned")[0]?.data).not.toHaveProperty("trackingUrl");
    expectHostOnlyLogged(t);
  });

  it("a URL that does not parse is dropped with no host to log; an empty one is just absent", async () => {
    const t = setup();
    await booked(t);
    expect((await post(t, "evt_1", "pickup", "not a url s3cr3t")).status).toBe(200);
    expect((await post(t, "evt_2", "pickup_complete", "")).status).toBe(200);
    expect(t.memory.state.deliveries[0]?.trackingUrl).toBe(
      "https://direct-order.uber.com/orders/fake",
    );
    expect(droppedLogs(t)).toHaveLength(1);
    expect(t.lines.join("\n")).not.toContain("s3cr3t");
  });
});
