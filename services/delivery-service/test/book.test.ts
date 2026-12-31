import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { ProviderRefusal } from "../src/provider";
import type { ProviderDelivery } from "../src/provider";
import {
  booked,
  COURIER,
  COURIER_DETAILS,
  getQuote,
  key,
  meta,
  MINUTE,
  QUOTE_INPUT,
  setup,
  START,
} from "./helpers";
import type { Setup } from "./helpers";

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

  describe("a courier service that refuses the request itself (D-241)", () => {
    const refusal = () => new ProviderRefusal("request_refused", ["dropoff_phone"]);
    const bookingOf = async (t: Setup) => ({
      orderId: uuidv7(),
      quoteId: (await getQuote(t)).best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    });
    const messages = (t: Setup) => t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);

    it("answers COURIER_REFUSED (422), frees the order and announces nothing", async () => {
      const t = setup();
      t.uber.control.create = refusal();
      const input = await bookingOf(t);
      await expect(t.h.book(input, meta())).rejects.toMatchObject({
        code: "COURIER_REFUSED",
        status: 422,
      });
      expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["refused"]);
      expect(t.events("delivery.created")).toHaveLength(0);
      expect(t.uber.calls.create).toHaveLength(1);
    });

    it("is never kept under the key: asked again, with a new delivery id, and booked once Uber takes it", async () => {
      const t = setup();
      t.uber.control.create = refusal();
      const input = await bookingOf(t);
      for (let i = 0; i < 2; i += 1) {
        await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "COURIER_REFUSED" });
      }
      // Whatever Uber says now is the answer, not what it said before.
      t.uber.control.create = new ProviderRefusal("rejected");
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
      const out = await t.h.book(input, meta());
      expect(out).toMatchObject({ feeCents: 800 });
      expect(new Set(t.uber.calls.create.map((c) => c.deliveryId)).size).toBe(4);
      // Booked: the kept answer, and Uber is not asked again.
      t.uber.control.create = refusal();
      expect(await t.h.book(input, meta())).toEqual(out);
      expect(t.uber.calls.create).toHaveLength(4);
    });

    it("the same quote once it has expired is QUOTE_EXPIRED, without asking", async () => {
      const t = setup();
      t.uber.control.create = refusal();
      const input = await bookingOf(t);
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "COURIER_REFUSED" });
      t.advance(16 * MINUTE);
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
      expect(t.uber.calls.create).toHaveLength(1);
    });

    it("after an unknown outcome it proves nothing: UNAVAILABLE, and the order stays reserved", async () => {
      const t = setup();
      t.uber.control.create = new Error("timeout");
      const input = await bookingOf(t);
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      t.uber.control.create = refusal();
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["requested"]);
      expect(messages(t).some((l) => l["message"] === "book_unresolved")).toBe(true);
      expect(messages(t).some((l) => l["message"] === "book_refused")).toBe(false);
    });

    it("the log says what was refused, by our own words only: never a number, a name or Uber's text", async () => {
      const t = setup();
      t.uber.control.create = refusal();
      const input = await bookingOf(t);
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "COURIER_REFUSED" });
      expect(messages(t)).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "book_refused",
          provider: "uber_direct",
          kind: "request_refused",
          fields: ["dropoff_phone"],
          deliveryId: t.memory.state.deliveries[0]?.id,
        }),
      );
      const logged = t.lines.join("\n");
      for (const value of ["2045550100", "2045550142", "Corner Grocer", "Ana", "Groceries"]) {
        expect(logged).not.toContain(value);
      }
    });

    it("a store's phone number is named in the log for staff, and answers UNAVAILABLE", async () => {
      const t = setup();
      t.uber.control.create = new ProviderRefusal("rejected", ["pickup_phone"]);
      await expect(t.h.book(await bookingOf(t), meta())).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["refused"]);
      expect(messages(t)).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "book_refused",
          kind: "rejected",
          fields: ["pickup_phone"],
        }),
      );
    });

    it("no other refusal answers it", async () => {
      for (const [kind, code] of [
        ["no_coverage", "NO_COVERAGE"],
        ["quote_expired", "QUOTE_EXPIRED"],
        ["not_cancellable", "UNAVAILABLE"],
        ["rejected", "UNAVAILABLE"],
        ["not_sent", "UNAVAILABLE"],
      ] as const) {
        const t = setup();
        t.uber.control.create = new ProviderRefusal(kind);
        await expect(t.h.book(await bookingOf(t), meta())).rejects.toMatchObject({ code });
      }
    });

    it("a quote or a cancel refused that way is UNAVAILABLE, as before", async () => {
      const q = setup();
      q.uber.control.quote = refusal();
      await expect(q.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      const c = setup();
      const out = await booked(c);
      c.uber.control.cancel = refusal();
      await expect(
        c.h.cancel({ deliveryId: out.deliveryId, idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(c.memory.state.deliveries[0]).toMatchObject({ status: "created" });
      // Neither ever tried to answer a code its contract does not have.
      expect([...q.lines, ...c.lines].join("\n")).not.toContain("undeclared refusal");
    });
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

  it("an unknown outcome is asked about again for 50 minutes only, then never sent to Uber again", async () => {
    // Uber keeps an idempotency key 60 minutes: after that the same Create could book a second courier.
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
    t.advance(50 * MINUTE);
    await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.uber.calls.create).toHaveLength(2);
    t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
    t.lines.length = 0;
    for (const wait of [MINUTE, 24 * 60 * MINUTE]) {
      t.advance(wait);
      await expect(t.h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    expect(t.uber.calls.create).toHaveLength(2);
    // The order stays reserved: no other courier either, and staff can find it.
    expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["requested"]);
    expect(t.lines.map((l) => JSON.parse(l) as unknown)).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "book_unresolved",
        kind: "too_late_to_ask",
        deliveryId: t.memory.state.deliveries[0]?.id,
      }),
    );
  });

  /**
   * One key sent twice at once. The first call's Create is refused for certain (`refusal`) after
   * the second call resumed its row; the second one's then reaches Uber, which books one courier
   * per idempotency key (our delivery id), and `answer` says what comes back of it.
   */
  const sentTwice = async (t: Setup, refusal: ProviderRefusal, answer: "lost" | "received") => {
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    };
    const couriers = new Map<string, ProviderDelivery>();
    const atUber = () => {
      const deliveryId = t.uber.calls.create.at(-1)?.deliveryId ?? "";
      const known = couriers.get(deliveryId) ?? {
        providerDeliveryId: `del_${String(couriers.size + 1)}`,
        status: "created" as const,
        feeCents: 812,
      };
      couriers.set(deliveryId, known);
      return Promise.resolve(known);
    };
    let second: Promise<unknown> | undefined;
    let go: () => void = () => undefined;
    const firstIsOver = new Promise<void>((resolve) => (go = resolve));
    let asks: () => void = () => undefined;
    const secondAsks = new Promise<void>((resolve) => (asks = resolve));
    t.uber.control.create = async () => {
      if (t.uber.calls.create.length === 1) {
        second = t.h.book(input, meta());
        second.catch(() => undefined);
        await secondAsks;
        throw refusal;
      }
      const booked = await atUber();
      asks();
      await firstIsOver;
      if (answer === "lost") throw new Error("timeout");
      return booked;
    };
    const first = t.h.book(input, meta());
    await expect(first).rejects.toMatchObject({ code: "UNAVAILABLE" });
    go();
    t.uber.control.create = atUber;
    return { input, second, couriers };
  };

  it("a refused call never frees an order another call is booking: its lost answer is found again, one courier", async () => {
    for (const kind of ["not_sent", "quote_expired", "rejected", "request_refused"] as const) {
      const t = setup();
      const { input, second, couriers } = await sentTwice(t, new ProviderRefusal(kind), "lost");
      await expect(second).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["requested"]);
      expect(t.lines.some((l) => l.includes("book_unresolved"))).toBe(true);
      const out = await t.h.book(input, meta());
      expect(new Set(t.uber.calls.create.map((c) => c.deliveryId)).size).toBe(1);
      expect(couriers.size).toBe(1);
      expect(t.memory.state.deliveries).toHaveLength(1);
      expect(t.memory.state.deliveries[0]).toMatchObject({
        id: (out as { deliveryId: string }).deliveryId,
        status: "created",
        providerDeliveryId: "del_1",
      });
    }
  });

  it("when the other call's answer does arrive, its courier is the order's and nothing is cancelled", async () => {
    const t = setup();
    const { input, second } = await sentTwice(t, new ProviderRefusal("not_sent"), "received");
    const out = await second;
    expect(out).toMatchObject({ feeCents: 812 });
    expect(await t.h.book(input, meta())).toEqual(out);
    expect(t.uber.calls.cancel).toEqual([]);
    expect(t.events("delivery.created")).toHaveLength(1);
  });

  it("a retry that finds its order freed once it holds the row's lock books afresh, under a new delivery id", async () => {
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
    t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
    const refused = t.memory.state.deliveries[0];
    const real = t.deps.store;
    t.deps.store = {
      tx: (work, access) =>
        real.tx(
          (tx) =>
            work({
              ...tx,
              // Read just before the first call's refusal was committed.
              deliveryForOrder: async (id) =>
                (await tx.deliveryForOrder(id)) ??
                (refused === undefined ? undefined : { ...refused, status: "requested" }),
            }),
          access,
        ),
    };
    await expect(t.h.book(input, meta())).resolves.toMatchObject({ feeCents: 800 });
    const [first, second] = t.uber.calls.create;
    expect(second?.deliveryId).not.toBe(first?.deliveryId);
    expect(t.memory.state.deliveries.map((d) => d.status)).toEqual(["refused", "created"]);
  });

  /** A booking whose order staff free by hand while Uber is still answering. */
  const freedByHand = async (
    t: Setup,
    meanwhile: () => Promise<void> = () => Promise.resolve(),
  ) => {
    const q = await getQuote(t);
    const input = {
      orderId: uuidv7(),
      quoteId: q.best.quoteId,
      idempotencyKey: key(),
      courier: COURIER,
    };
    t.uber.control.create = async () => {
      const row = t.memory.state.deliveries[0];
      if (row !== undefined) row.status = "refused";
      await meanwhile();
      return { providerDeliveryId: "del_orphan", status: "created", feeCents: 812 };
    };
    return { input, answer: () => t.h.book(input, meta()) };
  };
  const logged = (t: Setup) => t.lines.map((l) => JSON.parse(l) as unknown);

  it("a courier booked for an order freed meanwhile is cancelled, and staff can find it at Uber", async () => {
    const t = setup();
    const { input, answer } = await freedByHand(t);
    await expect(answer()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.uber.calls.cancel).toEqual(["del_orphan"]);
    expect(t.events("delivery.created")).toHaveLength(0);
    expect(logged(t)).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "book_orphan_cancelled",
        deliveryId: t.uber.calls.create[0]?.deliveryId,
        providerDeliveryId: "del_orphan",
      }),
    );
    t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
    await expect(t.h.book(input, meta())).resolves.toMatchObject({ feeCents: 800 });
  });

  it("when that cancel fails, staff are told: an error with our delivery id and Uber's", async () => {
    const t = setup();
    t.uber.control.cancel = new Error("timeout");
    const { answer } = await freedByHand(t);
    await expect(answer()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(logged(t)).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "book_orphan_not_cancelled",
        deliveryId: t.uber.calls.create[0]?.deliveryId,
        providerDeliveryId: "del_orphan",
      }),
    );
  });

  it("when the same key booked again meanwhile, that booking is the answer and only the first courier is cancelled", async () => {
    const t = setup();
    let again: unknown;
    const { input, answer } = await freedByHand(t, async () => {
      t.uber.control.create = { providerDeliveryId: "del_2", status: "created", feeCents: 800 };
      again = await t.h.book(input, meta());
    });
    expect(await answer()).toEqual(again);
    expect(again).toMatchObject({ feeCents: 800 });
    expect(t.uber.calls.cancel).toEqual(["del_orphan"]);
    expect(t.events("delivery.created")).toHaveLength(1);
  });

  it("a courier that is already an order's is never cancelled as an orphan", async () => {
    const t = setup();
    const { input, answer } = await freedByHand(t, async () => {
      // Uber gives both Creates one delivery (the same quote).
      t.uber.control.create = {
        providerDeliveryId: "del_orphan",
        status: "created",
        feeCents: 812,
      };
      await t.h.book(input, meta());
    });
    await expect(answer()).resolves.toMatchObject({ feeCents: 812 });
    expect(t.uber.calls.cancel).toEqual([]);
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

  describe("a retry after an unknown outcome, Uber saying not cancellable: Uber is asked what became of it", () => {
    const retried = async (get: Setup["uber"]["control"]["get"]) => {
      const t = setup();
      const out = await booked(t);
      const input = { deliveryId: out.deliveryId, idempotencyKey: key() };
      t.uber.control.cancel = new Error("timeout");
      await expect(t.h.cancel(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      t.uber.control.cancel = new ProviderRefusal("not_cancellable");
      t.uber.control.get = get;
      return { t, input };
    };
    const at = (status: ProviderDelivery["status"], providerDeliveryId = "del_fake1") => ({
      providerDeliveryId,
      status,
      feeCents: 812,
    });

    it("cancelled: our first try did it. Recorded, published once, and answered ok", async () => {
      const { t, input } = await retried(at("cancelled"));
      expect(await t.h.cancel(input, meta())).toEqual({ ok: true });
      expect(await t.h.cancel(input, meta())).toEqual({ ok: true });
      expect(t.memory.state.deliveries[0]?.status).toBe("cancelled");
      expect(t.events("delivery.cancelled").map((e) => e.data)).toEqual([
        expect.objectContaining({ reasonCode: "order_cancelled" }),
      ]);
      expect(t.uber.calls.cancel).toHaveLength(2);
    });

    it("picked up, delivered or returned: INVALID_TRANSITION, so the caller stops asking", async () => {
      for (const status of ["picked_up", "delivered", "failed"] as const) {
        const { t, input } = await retried(at(status));
        await expect(t.h.cancel(input, meta())).rejects.toMatchObject({
          code: "INVALID_TRANSITION",
        });
        // Not our cancel after all: a later cancel of Uber's is reported as Uber's.
        expect(t.memory.state.deliveries[0]?.cancelRequestedAt).toBeUndefined();
        expect(t.events("delivery.cancelled")).toHaveLength(0);
      }
    });

    it("still before pickup, another delivery's answer, or no answer: UNAVAILABLE, asked again later", async () => {
      for (const get of [at("assigned"), at("cancelled", "del_other"), new Error("timeout")]) {
        const { t, input } = await retried(get);
        await expect(t.h.cancel(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
        expect(t.lines.some((l) => l.includes("cancel_unresolved"))).toBe(true);
        expect(t.memory.state.deliveries[0]?.status).toBe("created");
        expect(t.memory.state.deliveries[0]?.cancelRequestedAt).toBeDefined();
      }
    });
  });

  it("a delivery that was delivered or returned while Uber was cancelling it: INVALID_TRANSITION, its end and its last event kept", async () => {
    for (const status of ["failed", "delivered"] as const) {
      const t = setup();
      const out = await booked(t);
      t.uber.control.cancel = () => {
        const row = t.memory.state.deliveries[0];
        if (row !== undefined) row.status = status; // its webhook, meanwhile
        return Promise.resolve(undefined);
      };
      const input = { deliveryId: out.deliveryId, idempotencyKey: key() };
      for (let i = 0; i < 2; i += 1) {
        await expect(t.h.cancel(input, meta())).rejects.toMatchObject({
          code: "INVALID_TRANSITION",
        });
      }
      expect(t.uber.calls.cancel).toHaveLength(1);
      expect(t.memory.state.deliveries[0]?.status).toBe(status);
      expect(t.events("delivery.cancelled")).toHaveLength(0);
    }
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
