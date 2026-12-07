import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { ProviderRefusal } from "../src/provider";
import {
  booked,
  COURIER,
  COURIER_DETAILS,
  getQuote,
  key,
  meta,
  MINUTE,
  setup,
  START,
} from "./helpers";

describe("book", () => {
  it("books the quote and reports the booked fee (the courier's, not the quote's)", async () => {
    const t = setup();
    const out = await booked(t);
    expect(out).toMatchObject({
      provider: "uber_direct",
      feeCents: 812,
      status: "created",
      trackingUrl: "https://direct-order.uber.com/orders/fake",
    });
    const create = t.uber.calls.create[0];
    expect(create).toMatchObject({
      providerQuoteId: "dqt_fake1",
      deliveryId: out.deliveryId,
      orderId: out.orderId,
      ...COURIER_DETAILS,
    });
    expect(t.events("delivery.created").map((e) => e.data)).toEqual([
      {
        deliveryId: out.deliveryId,
        orderId: out.orderId,
        provider: "uber_direct",
        quoteId: out.quoteId,
        feeCents: 812,
        etaAt: out.etaAt,
        trackingUrl: out.trackingUrl,
      },
    ]);
    const got = await t.h.get({ deliveryId: out.deliveryId }, meta());
    expect(got).toMatchObject({ orderId: out.orderId, status: "created", feeCents: 812 });
  });

  it("an expired quote is refused with QUOTE_EXPIRED, never reused; a fresh one books", async () => {
    const t = setup();
    const old = await getQuote(t);
    t.advance(15 * MINUTE);
    const orderId = uuidv7();
    await expect(
      t.h.book(
        { orderId, quoteId: old.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
    expect(t.uber.calls.create).toHaveLength(0);
    t.uber.control.quote = {
      providerQuoteId: "dqt_fresh",
      feeCents: 860,
      etaAt: new Date(Date.parse("2026-12-03T13:10:00Z")),
      expiresAt: new Date(Date.parse("2026-12-03T12:30:00Z")),
    };
    const fresh = await getQuote(t);
    const out = await t.h.book(
      { orderId, quoteId: fresh.best.quoteId, idempotencyKey: key(), courier: COURIER },
      meta(),
    );
    expect(out).toMatchObject({ feeCents: 812 });
    expect(t.uber.calls.create[0]?.providerQuoteId).toBe("dqt_fresh");
  });

  it("a retry with the same key answers the same and books one courier; another input is refused", async () => {
    const t = setup();
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    };
    const first = await t.h.book(input, meta());
    expect(await t.h.book(input, meta())).toEqual(first);
    expect(t.uber.calls.create).toHaveLength(1);
    await expect(t.h.book({ ...input, orderId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("one courier per order, and a provider quote books once: CONFLICT", async () => {
    const t = setup();
    const out = await booked(t);
    const q = await getQuote(t);
    await expect(
      t.h.book(
        { orderId: out.orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      t.h.book(
        { orderId: uuidv7(), quoteId: out.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.uber.calls.create).toHaveLength(1);
  });

  it("an unknown quote is NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.h.book(
        { orderId: uuidv7(), quoteId: uuidv7(), idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a provider refusal frees the order (NO_COVERAGE, QUOTE_EXPIRED); the order can be booked again", async () => {
    for (const [kind, code] of [
      ["no_coverage", "NO_COVERAGE"],
      ["quote_expired", "QUOTE_EXPIRED"],
    ] as const) {
      const t = setup();
      t.uber.control.create = new ProviderRefusal(kind);
      const q = await getQuote(t);
      const orderId = uuidv7();
      await expect(
        t.h.book(
          { orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
          meta(),
        ),
      ).rejects.toMatchObject({ code });
      expect(t.events("delivery.created")).toHaveLength(0);
      t.uber.control.create = {
        providerDeliveryId: "del_2",
        status: "created",
        feeCents: 800,
      };
      const again = await getQuote(t);
      await expect(
        t.h.book(
          { orderId, quoteId: again.best.quoteId, idempotencyKey: key(), courier: COURIER },
          meta(),
        ),
      ).resolves.toMatchObject({ feeCents: 800 });
    }
  });

  it("an unknown outcome (outage, timeout) keeps the order reserved: the same key resumes with the same delivery id", async () => {
    const t = setup();
    t.uber.control.create = new Error("timeout");
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    };
    await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(t.h.book({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "CONFLICT",
    });
    t.uber.control.create = { providerDeliveryId: "del_1", status: "created", feeCents: 812 };
    t.advance(20 * MINUTE); // the quote has expired since: the provider decides, our row holds it
    const out = (await t.h.book(input, meta())) as { deliveryId: string };
    expect(t.uber.calls.create.map((c) => c.deliveryId)).toEqual([out.deliveryId, out.deliveryId]);
  });

  it("without the courier details (an older caller) it is UNAVAILABLE, asks no courier and reserves nothing", async () => {
    const t = setup();
    const q = await getQuote(t);
    const orderId = uuidv7();
    await expect(
      t.h.book({ orderId, quoteId: q.best.quoteId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.uber.calls.create).toHaveLength(0);
    expect(t.memory.state.deliveries).toHaveLength(0);
    await expect(
      t.h.book(
        { orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).resolves.toMatchObject({ feeCents: 812 });
  });

  it("a retry after a booking gets the kept answer even if the courier details were read again differently", async () => {
    const t = setup();
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: { ...COURIER, items: [...COURIER.items, { name: "Rice", quantity: 1 }] },
    };
    const first = await t.h.book(input, meta());
    const reread = {
      ...input,
      courier: {
        ...input.courier,
        customerFirstName: "Anna",
        items: [...input.courier.items].reverse(),
      },
    };
    expect(await t.h.book(reread, meta())).toEqual(first);
    expect(t.uber.calls.create).toHaveLength(1);
  });

  it("courier details that break the contract are refused before anything is asked", async () => {
    const t = setup();
    const q = await getQuote(t);
    const input = { orderId: uuidv7(), quoteId: q.best.quoteId, idempotencyKey: key() };
    for (const courier of [
      { ...COURIER, customerPhone: "204-555-0142" },
      { ...COURIER, items: [{ name: "Groceries", quantity: 3, unitPriceCents: 999 }] },
      { ...COURIER, customerLastName: "Silva" },
    ]) {
      await expect(t.h.book({ ...input, courier }, meta())).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    expect(t.uber.calls.create).toHaveLength(0);
    expect(t.memory.state.deliveries).toHaveLength(0);
  });

  it("never logs the names, phones or items it passes to the courier", async () => {
    const t = setup();
    await booked(t);
    t.uber.control.create = new ProviderRefusal("rejected");
    const q = await getQuote(t);
    await expect(
      t.h.book(
        { orderId: uuidv7(), quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const logged = t.lines.join("\n");
    expect(t.lines.length).toBeGreaterThan(0);
    for (const value of ["Corner Grocer", "2045550100", "Ana", "2045550142", "Groceries"]) {
      expect(logged).not.toContain(value);
    }
  });

  it("without the quote's provider configured it is UNAVAILABLE and reserves nothing", async () => {
    const t = setup();
    const q = await getQuote(t);
    t.deps.providers = {};
    await expect(
      t.h.book(
        { orderId: uuidv7(), quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.deliveries).toHaveLength(0);
  });

  it("any other definite refusal (a 4xx) frees the order and answers UNAVAILABLE", async () => {
    const t = setup();
    t.uber.control.create = new ProviderRefusal("rejected");
    const q = await getQuote(t);
    const orderId = uuidv7();
    const input = { orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER };
    await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["refused"]);
    t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
    // The same key asks again with a new delivery id (a new provider idempotency key).
    await expect(t.h.book(input, meta())).resolves.toMatchObject({ feeCents: 800 });
    const [first, second] = t.uber.calls.create;
    expect(first?.deliveryId).not.toBe(second?.deliveryId);
  });

  it("a Create that never reached the provider (no token, breaker open, 429) frees the order: UNAVAILABLE", async () => {
    const t = setup();
    t.uber.control.create = new ProviderRefusal("not_sent");
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    };
    await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["refused"]);
    t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
    await expect(t.h.book(input, meta())).resolves.toMatchObject({ feeCents: 800 });
  });

  it("a refusal after an unknown outcome is not taken as definite: the order stays reserved", async () => {
    const t = setup();
    t.uber.control.create = new Error("timeout");
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    };
    await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.advance(20 * MINUTE);
    t.uber.control.create = new ProviderRefusal("quote_expired");
    await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["requested"]);
    await expect(t.h.book({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const ids = t.uber.calls.create.map((c) => c.deliveryId);
    expect(new Set(ids).size).toBe(1);
    expect(t.lines.some((l) => l.includes("book_unresolved"))).toBe(true);
  });

  it("the pickup time sent to the courier is never in the past", async () => {
    const t = setup();
    const q = await getQuote(t);
    t.advance(12 * MINUTE); // past the quote's ready time (12:10), before it expires (12:15)
    await t.h.book(
      { orderId: uuidv7(), quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
      meta(),
    );
    expect(t.uber.calls.create[0]?.readyAt.getTime()).toBe(START + 12 * MINUTE);
  });

  it("two bookings of one order racing past the check: the loser is CONFLICT, not UNAVAILABLE", async () => {
    const t = setup();
    const out = await booked(t);
    const q = await getQuote(t);
    const real = t.deps.store;
    t.deps.store = {
      tx: (work, access) =>
        real.tx(
          (tx) => work({ ...tx, deliveryForOrder: () => Promise.resolve(undefined) }),
          access,
        ),
    };
    await expect(
      t.h.book(
        { orderId: out.orderId, quoteId: q.best.quoteId, idempotencyKey: key(), courier: COURIER },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("cancel", () => {
  it("cancels before pickup, publishes delivery.cancelled once, and a retry answers the same", async () => {
    const t = setup();
    const out = await booked(t);
    const input = { deliveryId: out.deliveryId, idempotencyKey: key() };
    expect(await t.h.cancel(input, meta())).toEqual({ ok: true });
    expect(await t.h.cancel(input, meta())).toEqual({ ok: true });
    expect(t.uber.calls.cancel).toEqual(["del_fake1"]);
    expect(t.events("delivery.cancelled").map((e) => e.data)).toEqual([
      expect.objectContaining({ deliveryId: out.deliveryId, reasonCode: "order_cancelled" }),
    ]);
    expect(await t.h.get({ deliveryId: out.deliveryId }, meta())).toMatchObject({
      status: "cancelled",
    });
    // Already cancelled, with a new key: nothing more to do.
    expect(await t.h.cancel({ ...input, idempotencyKey: key() }, meta())).toEqual({ ok: true });
    expect(t.uber.calls.cancel).toHaveLength(1);
  });

  it("after pickup it is INVALID_TRANSITION, from our status or from the provider's refusal", async () => {
    const t = setup();
    const out = await booked(t);
    const row = t.memory.state.deliveries[0];
    if (row !== undefined) row.status = "picked_up";
    await expect(
      t.h.cancel({ deliveryId: out.deliveryId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    const late = setup();
    const b = await booked(late);
    late.uber.control.cancel = new ProviderRefusal("not_cancellable");
    await expect(
      late.h.cancel({ deliveryId: b.deliveryId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(late.events("delivery.cancelled")).toHaveLength(0);
  });

  it("a retry after an unknown outcome is not refused when the provider says not cancellable", async () => {
    const t = setup();
    const out = await booked(t);
    const input = { deliveryId: out.deliveryId, idempotencyKey: key() };
    t.uber.control.cancel = new Error("timeout"); // Uber may have cancelled it
    await expect(t.h.cancel(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.uber.control.cancel = new ProviderRefusal("not_cancellable");
    await expect(t.h.cancel(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.lines.some((l) => l.includes("cancel_unresolved"))).toBe(true);
    // A definite refusal on a first attempt is still INVALID_TRANSITION, and stays so on a retry.
    const late = setup();
    const b = await booked(late);
    late.uber.control.cancel = new ProviderRefusal("not_cancellable");
    const again = { deliveryId: b.deliveryId, idempotencyKey: key() };
    await expect(late.h.cancel(again, meta())).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    await expect(late.h.cancel(again, meta())).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
  });

  it("reads the delivery with its row lock, so a webhook's change committing meanwhile is not overwritten", async () => {
    const t = setup();
    const out = await booked(t);
    t.memory.deliveryReads.length = 0;
    await t.h.cancel({ deliveryId: out.deliveryId, idempotencyKey: key() }, meta());
    expect(t.memory.deliveryReads.length).toBeGreaterThan(0);
    expect(t.memory.deliveryReads.filter((r) => !r.lock)).toEqual([]);
  });

  it("any other definite refusal of a cancel is UNAVAILABLE and does not make a retry unresolved", async () => {
    const t = setup();
    const out = await booked(t);
    const input = { deliveryId: out.deliveryId, idempotencyKey: key() };
    t.uber.control.cancel = new ProviderRefusal("rejected"); // nothing was cancelled
    await expect(t.h.cancel(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.deliveries[0]?.cancelRequestedAt).toBeUndefined();
    t.uber.control.cancel = new ProviderRefusal("not_cancellable");
    await expect(t.h.cancel(input, meta())).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
  });

  it("an unknown delivery is NOT_FOUND; an outage is UNAVAILABLE and changes nothing", async () => {
    const t = setup();
    await expect(
      t.h.cancel({ deliveryId: uuidv7(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(t.h.get({ deliveryId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const out = await booked(t);
    t.uber.control.cancel = new Error("503");
    await expect(
      t.h.cancel({ deliveryId: out.deliveryId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.deliveries[0]?.status).toBe("created");
  });
});
