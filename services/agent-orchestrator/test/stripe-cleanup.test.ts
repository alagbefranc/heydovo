import { describe, expect, it } from "vitest";

import { cancelIntents, recordingIntents, unrecorded } from "./integration/stripe-cleanup";

/**
 * The clean-up of test/integration's Stripe test payments (docs/PENDING.md: each run left
 * unconfirmed PaymentIntents in the owner's Stripe test account). The real run reaches Stripe's
 * test mode only through order-booking's gate (test/bindings/stripe-gate.ts) and only with a test
 * key; here a stand-in answers as Stripe would, so the rules are checked without a key: only the
 * PaymentIntents this run created are recorded, only those are cancelled, by their own ids, and
 * only while they still wait for a card or a capture.
 */

const API = "https://api.stripe.com";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Stripe as the gate passes it on: PaymentIntents by id, each request recorded. */
function stripeStandIn(statuses: Record<string, string>, failing: string[] = []) {
  const requests: string[] = [];
  const stripe = async (request: Request) => {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}`);
    const [, , , id, action] = url.pathname.split("/");
    if (id !== undefined && failing.includes(id)) return json({ error: {} }, 500);
    if (request.method === "POST" && url.pathname === "/v1/payment_intents") {
      await request.text();
      return json({ id: "pi_new1", object: "payment_intent", livemode: false });
    }
    const status = id === undefined ? undefined : statuses[id];
    if (status === undefined) return json({ error: { code: "resource_missing" } }, 404);
    if (request.method === "POST" && action === "cancel") {
      expect(await request.text()).toBe("cancellation_reason=abandoned");
      if (id !== undefined) statuses[id] = "canceled";
      return json({ id, status: "canceled", livemode: false });
    }
    return json({ id, status, livemode: false });
  };
  return { requests, stripe };
}

describe("recording the PaymentIntents this run creates", () => {
  it("records the id of each PaymentIntent a create made, and nothing else", async () => {
    const recorded: string[] = [];
    const stand = stripeStandIn({ pi_old: "requires_payment_method" });
    const stripe = recordingIntents(stand.stripe, (id) => recorded.push(id));
    const form = { "content-type": "application/x-www-form-urlencoded" };
    // A create: its answer goes back unchanged, and its id is kept.
    const created = await stripe(
      new Request(`${API}/v1/payment_intents`, {
        method: "POST",
        headers: form,
        body: "amount=1549",
      }),
    );
    expect(await created.json()).toMatchObject({ id: "pi_new1" });
    // A read, a cancel and another kind of object are not creates of a PaymentIntent.
    await stripe(new Request(`${API}/v1/payment_intents/pi_old`));
    await stripe(
      new Request(`${API}/v1/payment_intents/pi_old/cancel`, {
        method: "POST",
        headers: form,
        body: "cancellation_reason=abandoned",
      }),
    );
    await stripe(new Request(`${API}/v1/customers`, { method: "POST", headers: form, body: "" }));
    expect(recorded).toEqual(["pi_new1"]);
  });

  it("a refused create, a live-mode answer or an answer that is not a PaymentIntent id records nothing", async () => {
    const recorded: string[] = [];
    for (const answer of [
      json({ error: { code: "card_declined" } }, 402),
      json({ id: "pi_live1", livemode: true }),
      json({ id: "cus_123", livemode: false }),
      json({ id: "pi_../../v1/customers", livemode: false }),
      new Response("not json"),
    ]) {
      const stripe = recordingIntents(
        () => Promise.resolve(answer),
        (id) => recorded.push(id),
      );
      await stripe(new Request(`${API}/v1/payment_intents`, { method: "POST", body: "amount=1" }));
    }
    expect(recorded).toEqual([]);
  });
});

describe("the wiring check: the recorder is still on the wallet's outbound", () => {
  // In a run with a Stripe test key, the PaymentIntents the wallet's own database names (its link
  // rows) must all have been recorded at the gate; global-setup.ts fails the run otherwise.
  it("link tests ran (the wallet made PaymentIntents) and none was recorded: every one is named", () => {
    expect(unrecorded(["pi_a1", "pi_b2", "pi_a1"], [])).toEqual(["pi_a1", "pi_b2"]);
  });

  it("one the gate missed is named, even when others were recorded", () => {
    expect(unrecorded(["pi_a1", "pi_b2"], ["pi_a1"])).toEqual(["pi_b2"]);
  });

  it("all recorded, or no link test ran (a subset of the files): nothing named", () => {
    expect(unrecorded(["pi_a1"], ["pi_a1", "pi_c3"])).toEqual([]);
    expect(unrecorded([], [])).toEqual([]);
  });

  it("an id with an underscore, which the wallet stores, is recorded like any other", async () => {
    const recorded: string[] = [];
    const stripe = recordingIntents(
      () => Promise.resolve(json({ id: "pi_3Mt_x9", livemode: false })),
      (id) => recorded.push(id),
    );
    await stripe(new Request(`${API}/v1/payment_intents`, { method: "POST", body: "amount=1" }));
    expect(recorded).toEqual(["pi_3Mt_x9"]);
  });
});

describe("cancelling them when the run ends", () => {
  it("cancels each one still waiting, once, by its own id; one already cancelled or paid is left", async () => {
    const stand = stripeStandIn({
      pi_open: "requires_payment_method",
      pi_held: "requires_capture",
      pi_gone: "canceled",
      pi_paid: "succeeded",
      pi_other: "requires_payment_method",
    });
    const out = await cancelIntents(
      ["pi_open", "pi_held", "pi_gone", "pi_paid", "pi_open"],
      stand.stripe,
    );
    expect(out).toEqual({ made: 4, cancelled: 2, left: 2, failed: 0 });
    expect(stand.requests).toEqual([
      "GET /v1/payment_intents/pi_open",
      "POST /v1/payment_intents/pi_open/cancel",
      "GET /v1/payment_intents/pi_held",
      "POST /v1/payment_intents/pi_held/cancel",
      "GET /v1/payment_intents/pi_gone",
      "GET /v1/payment_intents/pi_paid",
    ]);
    // A PaymentIntent this run did not make is never touched.
    expect(stand.requests.join("\n")).not.toContain("pi_other");
  });

  it("a failure is counted and the rest are still cancelled; an id that is not a PaymentIntent's is never sent", async () => {
    const stand = stripeStandIn(
      { pi_down: "requires_payment_method", pi_open: "requires_payment_method" },
      ["pi_down"],
    );
    const thrower = async (request: Request) => {
      if (request.url.endsWith("/pi_boom")) throw new Error("network");
      return stand.stripe(request);
    };
    const out = await cancelIntents(["pi_down", "pi_boom", "../customers", "pi_open"], thrower);
    expect(out).toEqual({ made: 4, cancelled: 1, left: 0, failed: 3 });
    expect(stand.requests).not.toContain("GET /v1/customers");
    expect(stand.requests).toContain("POST /v1/payment_intents/pi_open/cancel");
  });

  it("nothing made, nothing asked", async () => {
    const stand = stripeStandIn({});
    expect(await cancelIntents([], stand.stripe)).toEqual({
      made: 0,
      cancelled: 0,
      left: 0,
      failed: 0,
    });
    expect(stand.requests).toEqual([]);
  });
});
