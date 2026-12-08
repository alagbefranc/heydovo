import {
  authSecurityEvents,
  authSecurityMethods,
  walletPaymentsEvents,
  walletPaymentsMethods,
} from "@heydovo/contracts";
import { backoffMs, retryPolicy, RpcError, RpcOutcomeUnknownError } from "@heydovo/sdk";
import type { InjectedFailure } from "@heydovo/sdk/testing";
import { describe, expect, it, vi } from "vitest";

import { requestHash } from "../src/deps";
import {
  LEASE_MARGIN_MS,
  LEASE_MS,
  linkKey,
  MINT_TIMEOUT_MS,
  ORDERS_QUERY_MS,
  PEER_CONNECT_MS,
  PEER_QUERY_MS,
  SDK_FIRST_BACKOFF_MS,
  SDK_WRITE_MS,
  STRIPE_MS,
  underLease,
  WALLET_AUTH_TRIES,
} from "../src/lease";
import { refuse } from "../src/refuse";
import type { Store } from "../src/store";
import sdkClientSource from "../../../packages/sdk/src/rpc/client.ts?raw";
import authDbSource from "../../auth-security-service/src/db.ts?raw";
import walletAuthSource from "../../wallet-payments-service/src/auth-security.ts?raw";
import walletDbSource from "../../wallet-payments-service/src/db.ts?raw";
import walletStripeSource from "../../wallet-payments-service/src/stripe-fetch.ts?raw";
import ordersDbSource from "../src/db.ts?raw";
import {
  APPROVAL,
  bookingDraft,
  draft,
  key,
  meta,
  MINUTE,
  must,
  pinVerified,
  ready,
  refusal,
  setup,
  staff,
  USER,
} from "./helpers";
import type { T } from "./helpers";

/**
 * D-164: a stored answer never holds a link URL (each carries a live bearer token). The first call
 * answers the link; a repeat of its key mints it again under the same downstream key and input
 * (auth-security re-keys the link: a new token, the same expiry; the wallet re-mints its `pay_link`
 * or answers its Checkout URL), never runs the change again, and answers INVALID_TRANSITION once
 * the order, booking or extra has moved on. The real re-key (a new token, the old URL dead) is
 * test/bindings/flows.test.ts's, with the real auth-security Worker.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";
const METHODS = ["requestConfirmation", "requestBookingConfirmation", "requestExtraConfirmation"];
const FAKE_PIN_URL = "https://pay.example.test/p/xyz";
const FAKE_PAY_URL = "https://pay.example.test/l/abc";

/** Every stored answer of the three methods, as JSON. */
const storedAnswers = (t: T) => {
  const rows = [...t.memory.state.keyed].filter(([k]) =>
    METHODS.some((m) => k.startsWith(`${m}:`)),
  );
  expect(rows.length).toBeGreaterThan(0);
  return JSON.stringify(rows.map(([, row]) => row.response));
};
const expectNoLinkStored = (t: T) => {
  const json = storedAnswers(t);
  for (const banned of ["https://", "pinLinkUrl", "payLinkUrl", "example.test"]) {
    expect(json).not.toContain(banned);
  }
};
const storedOf = (t: T, method: string, idempotencyKey: string) =>
  must(t.memory.state.keyed.get(`${method}:${idempotencyKey}`)).response;

/**
 * Replaces the stored answer with one as written before D-164 (a live URL in it); both fields, so
 * a link of the other kind than the one minted is dropped too.
 */
function storeOldAnswer(t: T, method: string, idempotencyKey: string) {
  const row = must(t.memory.state.keyed.get(`${method}:${idempotencyKey}`));
  t.memory.state.keyed.set(`${method}:${idempotencyKey}`, {
    ...row,
    response: {
      ...(row.response as object),
      pinLinkUrl: "https://old.example.test/l/dead-token-from-an-old-answer",
      payLinkUrl: "https://old.example.test/l/another-dead-token",
    },
  });
}

/**
 * Another call with the same key answers (and records it) after `reads` of this call's
 * transactions: the keyed read and the ref's read, so before the mint.
 */
function answeredMeanwhile(
  t: T,
  method: string,
  input: Record<string, unknown> & { idempotencyKey: string },
  reads = 2,
) {
  const inner = t.deps.store;
  let n = 0;
  const record = async () => {
    t.memory.state.keyed.set(`${method}:${input.idempotencyKey}`, {
      requestHash: await requestHash(input),
      response: { status: "AWAITING_PAYMENT" },
      createdAt: new Date(t.now()),
    });
  };
  (t.deps as { store: Store }).store = {
    tx: async (actor, work, access) => {
      const out = await inner.tx(actor, work, access);
      n += 1;
      if (n === reads) await record();
      return out;
    },
  };
}

/** The key recorded by another call while this one mints (wallet's link), before its commit. */
async function answeredAtMint(
  t: T,
  method: string,
  input: Record<string, unknown> & { idempotencyKey: string },
) {
  const hash = await requestHash(input);
  t.control.onLink = () => {
    t.memory.state.keyed.set(`${method}:${input.idempotencyKey}`, {
      requestHash: hash,
      response: { status: "AWAITING_PAYMENT" },
      createdAt: new Date(t.now()),
    });
  };
}

const statusesOf = (t: T, refType: "order" | "booking", id: string) =>
  t.memory.state.statusEvents
    .filter((e) => e.refType === refType && e.refId === id)
    .map((e) => e.to);

describe("requestConfirmation (D-164): no link stored, a repeat re-mints it", () => {
  const yes = (d: { draftId: string; summaryHash: string }) => ({
    draftId: d.draftId,
    summaryHash: d.summaryHash,
    idempotencyKey: key("yes"),
  });

  it("a PIN link: the answer has it, the stored answer has none; a repeat asks auth-security again, identically, once moved", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    const first = (await t.h.requestConfirmation(input, meta())) as Record<string, unknown>;
    expect(first).toEqual({
      status: "AWAITING_PAYMENT",
      paymentPlan: d.paymentPlan,
      pinLinkUrl: FAKE_PIN_URL,
      expiresAt: new Date(t.now() + 10 * MINUTE).toISOString(),
    });
    expectNoLinkStored(t);
    expect(storedOf(t, "requestConfirmation", input.idempotencyKey)).toEqual({
      status: "AWAITING_PAYMENT",
      paymentPlan: d.paymentPlan,
      expiresAt: first["expiresAt"],
    });

    t.advance(MINUTE);
    const again = (await t.h.requestConfirmation(input, meta())) as Record<string, unknown>;
    expect(again).toEqual(first);
    const asked = t.calls(t.fakes.auth, "createSecureLink");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    // Never the change again: one move, one event, the answer still without its link.
    expect(statusesOf(t, "order", d.draftId)).toEqual([
      "DRAFT",
      "SUMMARY_SHOWN",
      "AWAITING_PAYMENT",
    ]);
    expect(t.events("order.awaiting_payment")).toHaveLength(1);
    expectNoLinkStored(t);
  });

  it("a payment link: the same, the wallet asked again with the same input", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    const first = (await t.h.requestConfirmation(input, meta())) as Record<string, unknown>;
    expect(first["payLinkUrl"]).toBe(FAKE_PAY_URL);
    expectNoLinkStored(t);
    const again = (await t.h.requestConfirmation(input, meta())) as Record<string, unknown>;
    expect(again).toEqual(first);
    const asked = t.calls(t.fakes.wallet, "createPaymentLink");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    expect(t.events("order.awaiting_payment")).toHaveLength(1);
    expect(statusesOf(t, "order", d.draftId).filter((s) => s === "AWAITING_PAYMENT")).toHaveLength(
      1,
    );
  });

  it("order.awaiting_payment carries no link, and no link reaches the logs", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    await t.h.requestConfirmation(input, meta());
    await t.h.requestConfirmation(input, meta());
    const [event] = t.events("order.awaiting_payment");
    expect(Object.keys(must(event).data as object).sort()).toEqual(["method", "orderId", "ref"]);
    expect(JSON.stringify(t.memory.state.events)).not.toContain("https://pay.");
    expect(t.lines.join("\n")).not.toContain("example.test");
  });

  for (const [name, moveOn] of [
    [
      "confirmed by the PIN",
      async (t: T, d: Drafted) => {
        await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
        expect(t.order(d.draftId).status).toBe("CONFIRMED");
      },
    ],
    [
      "cancelled",
      async (t: T, d: Drafted) => {
        await t.h.cancel(
          {
            refId: d.draftId,
            by: "user",
            reason: "changed my mind",
            confirm: true,
            idempotencyKey: key(),
          },
          meta(),
        );
        expect(t.order(d.draftId).status).toBe("CANCELLED");
      },
    ],
    [
      "expired by the sweep",
      async (t: T, d: Drafted) => {
        t.advance(10 * MINUTE + 1);
        await t.h.runDue(SWEEP);
        expect(t.order(d.draftId).status).toBe("EXPIRED");
      },
    ],
    [
      "past its payment expiry (not yet swept)",
      (t: T) => {
        t.advance(10 * MINUTE);
        return Promise.resolve();
      },
    ],
    [
      "another summary on the row",
      (t: T, d: Drafted) => {
        t.order(d.draftId).summaryHash = "1".repeat(64);
        return Promise.resolve();
      },
    ],
  ] as const) {
    it(`moved on (${name}): INVALID_TRANSITION, no new link asked`, async () => {
      const t = setup();
      const d = await draft(t, { fulfilment: "pickup" });
      const input = yes(d);
      await t.h.requestConfirmation(input, meta());
      await moveOn(t, d);
      const before = statusesOf(t, "order", d.draftId);
      expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe(
        "INVALID_TRANSITION",
      );
      expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(1);
      expect(statusesOf(t, "order", d.draftId)).toEqual(before);
    });
  }

  it("auth-security will not re-key the link (used, voided or expired there): INVALID_TRANSITION, nothing changed", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    await t.h.requestConfirmation(input, meta());
    t.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("INVALID_TRANSITION");
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    expect(statusesOf(t, "order", d.draftId)).toEqual([
      "DRAFT",
      "SUMMARY_SHOWN",
      "AWAITING_PAYMENT",
    ]);
  });

  it("the wallet's LINK_EXPIRED on a repeat: INVALID_TRANSITION, and the order is not expired (unlike a first YES)", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    await t.h.requestConfirmation(input, meta());
    t.fakes.wallet.failNext("createPaymentLink", { code: "LINK_EXPIRED" });
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("INVALID_TRANSITION");
    expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    expect(statusesOf(t, "order", d.draftId)).not.toContain("EXPIRED");
  });

  it("a failure on a repeat: UNAVAILABLE, nothing changed, and a later repeat gets its link", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    const first = await t.h.requestConfirmation(input, meta());
    const row = JSON.stringify(t.order(d.draftId));
    const kept = JSON.stringify(storedOf(t, "requestConfirmation", input.idempotencyKey));
    // One try each: a mint is never retried inside a call (D-164 amended).
    t.fakes.auth.failNext("createSecureLink", { code: "UNAVAILABLE" });
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    // An unknown outcome holds the key's mint lease to its end (D-164 amended): wait it out.
    t.advance(LEASE_MS);
    t.fakes.auth.failNext("createSecureLink", "transport");
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(JSON.stringify(t.order(d.draftId))).toBe(row);
    expect(JSON.stringify(storedOf(t, "requestConfirmation", input.idempotencyKey))).toBe(kept);
    t.advance(LEASE_MS);
    expect(await t.h.requestConfirmation(input, meta())).toEqual(first);
  });

  it("an answer stored before D-164 with a URL in it: that URL is never answered", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    await t.h.requestConfirmation(input, meta());
    storeOldAnswer(t, "requestConfirmation", input.idempotencyKey);
    const again = (await t.h.requestConfirmation(input, meta())) as Record<string, unknown>;
    expect(again["pinLinkUrl"]).toBe(FAKE_PIN_URL);
    expect(JSON.stringify(again)).not.toContain("old.example.test");
    // Once paid, the old answer gives nothing at all.
    await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
    const late = await refusal(t.h.requestConfirmation(input, meta()));
    expect(late.code).toBe("INVALID_TRANSITION");
    expect(JSON.stringify(late)).not.toContain("old.example.test");
  });

  it("no late mint: the key answered by another call before this one mints: UNAVAILABLE, nothing minted or moved", async () => {
    const t = setup();
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    answeredMeanwhile(t, "requestConfirmation", input);
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(0);
    expect(t.order(d.draftId).status).toBe("SUMMARY_SHOWN");
  });

  it("the key answered by another call while this one minted: UNAVAILABLE at the commit, never a stored answer", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t, { fulfilment: "pickup" });
    const input = yes(d);
    await answeredAtMint(t, "requestConfirmation", input);
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(t.calls(t.fakes.wallet, "createPaymentLink")).toHaveLength(1);
    expect(t.order(d.draftId).status).toBe("SUMMARY_SHOWN");
    expect(t.events("order.awaiting_payment")).toHaveLength(0);
  });
});

interface Drafted {
  draftId: string;
  ref: string;
  summaryHash: string;
  totals: { totalCents: number };
}

describe("requestBookingConfirmation (D-164)", () => {
  const yes = (d: { draftId: string; summaryHash: string }) => ({
    draftId: d.draftId,
    summaryHash: d.summaryHash,
    idempotencyKey: key("yes"),
  });
  const booking = (t: T, id: string) => must(t.memory.state.bookings.find((b) => b.id === id));

  it("the link answered, none stored; a repeat asks the wallet again with the same input (its slot's end), the slot held once", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    const input = yes(d);
    const first = (await t.h.requestBookingConfirmation(input, meta())) as Record<string, unknown>;
    expect(first).toMatchObject({ status: "AWAITING_PAYMENT", payLinkUrl: FAKE_PAY_URL });
    expectNoLinkStored(t);
    const again = await t.h.requestBookingConfirmation(input, meta());
    expect(again).toEqual(first);
    const asked = t.calls(t.fakes.wallet, "createPaymentLink");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    expect(asked[0]).toMatchObject({ refType: "booking", slotEndsAt: "2026-12-05T17:00:00.000Z" });
    expect(t.calls(t.fakes.vendors, "holdSlot")).toHaveLength(1);
    expect(statusesOf(t, "booking", d.draftId)).toEqual([
      "DRAFT",
      "SUMMARY_SHOWN",
      "AWAITING_PAYMENT",
    ]);
  });

  for (const [name, moveOn] of [
    [
      "paid: BOOKED",
      async (t: T, d: Drafted) => {
        await t.deliver(walletPaymentsEvents["payment.succeeded"], {
          userId: USER,
          refType: "booking",
          refId: d.draftId,
          amountCents: d.totals.totalCents,
          method: "link",
        });
        expect(booking(t, d.draftId).status).toBe("BOOKED");
      },
    ],
    [
      "expired by the sweep",
      async (t: T, d: Drafted) => {
        t.advance(30 * MINUTE + 1);
        await t.h.runDue(SWEEP);
        expect(booking(t, d.draftId).status).toBe("EXPIRED");
      },
    ],
    [
      "past its payment expiry (not yet swept)",
      (t: T) => {
        t.advance(30 * MINUTE);
        return Promise.resolve();
      },
    ],
    [
      "another summary on the row",
      (t: T, d: Drafted) => {
        booking(t, d.draftId).summaryHash = "1".repeat(64);
        return Promise.resolve();
      },
    ],
  ] as const) {
    it(`moved on (${name}): INVALID_TRANSITION, no new link asked`, async () => {
      const t = setup();
      const d = await bookingDraft(t);
      const input = yes(d);
      await t.h.requestBookingConfirmation(input, meta());
      await moveOn(t, d);
      expect((await refusal(t.h.requestBookingConfirmation(input, meta()))).code).toBe(
        "INVALID_TRANSITION",
      );
      expect(t.calls(t.fakes.wallet, "createPaymentLink")).toHaveLength(1);
    });
  }

  it("the wallet's LINK_EXPIRED on a repeat: INVALID_TRANSITION, the booking not expired", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    const input = yes(d);
    await t.h.requestBookingConfirmation(input, meta());
    t.fakes.wallet.failNext("createPaymentLink", { code: "LINK_EXPIRED" });
    expect((await refusal(t.h.requestBookingConfirmation(input, meta()))).code).toBe(
      "INVALID_TRANSITION",
    );
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
  });

  it("a failure on a repeat (the wallet's one try): UNAVAILABLE, nothing changed", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    const input = yes(d);
    const first = await t.h.requestBookingConfirmation(input, meta());
    const row = JSON.stringify(booking(t, d.draftId));
    t.fakes.wallet.failNext("createPaymentLink", { code: "UNAVAILABLE" });
    expect((await refusal(t.h.requestBookingConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(JSON.stringify(booking(t, d.draftId))).toBe(row);
    // An unknown outcome holds the key's mint lease to its end (D-164 amended): wait it out.
    t.advance(LEASE_MS);
    expect(await t.h.requestBookingConfirmation(input, meta())).toEqual(first);
  });

  it("an answer stored before D-164 with a URL in it is never answered", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    const input = yes(d);
    await t.h.requestBookingConfirmation(input, meta());
    storeOldAnswer(t, "requestBookingConfirmation", input.idempotencyKey);
    const again = await t.h.requestBookingConfirmation(input, meta());
    expect(JSON.stringify(again)).not.toContain("old.example.test");
    expect((again as Record<string, unknown>)["payLinkUrl"]).toBe(FAKE_PAY_URL);
  });

  it("no late mint: answered by another call before this one mints: UNAVAILABLE, no link asked", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    const input = yes(d);
    answeredMeanwhile(t, "requestBookingConfirmation", input);
    expect((await refusal(t.h.requestBookingConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(t.calls(t.fakes.wallet, "createPaymentLink")).toHaveLength(0);
    expect(booking(t, d.draftId).status).toBe("SUMMARY_SHOWN");
  });

  it("answered by another call while this one minted: UNAVAILABLE at the commit", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    const input = yes(d);
    await answeredAtMint(t, "requestBookingConfirmation", input);
    expect((await refusal(t.h.requestBookingConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(booking(t, d.draftId).status).toBe("SUMMARY_SHOWN");
  });
});

const overCap = (t: T) =>
  must(t.events("delivery.over_cap")[0]).data as { extraCents: number; extraSummaryHash: string };
/** READY with an open over-cap choice (an extra of 200); `link`: the order and extra by link. */
async function choice(t: T, link = false) {
  t.control.quotes = [800, 1500, 1500];
  if (!link) return ready(t);
  t.control.card = undefined;
  const d = await draft(t);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
    meta(),
  );
  await t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "order",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
    method: "link",
  });
  await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  return d;
}

describe("requestExtraConfirmation (D-164)", () => {
  const yes = (t: T, d: Drafted) => ({
    orderId: d.draftId,
    userId: USER,
    summaryHash: overCap(t).extraSummaryHash,
    idempotencyKey: key("extra"),
  });
  const extraLinks = (t: T) =>
    t.calls(t.fakes.auth, "createSecureLink").filter((c) => c["amountCents"] === 200);

  it("the PIN link answered, none stored; a repeat asks auth-security again identically, payBy untouched", async () => {
    const t = setup();
    const d = await choice(t);
    const input = yes(t, d);
    const first = (await t.h.requestExtraConfirmation(input, meta())) as Record<string, unknown>;
    expect(first).toMatchObject({ status: "AWAITING_PAYMENT", pinLinkUrl: FAKE_PIN_URL });
    expectNoLinkStored(t);
    const payBy = t.order(d.draftId).overCap?.payBy?.toISOString();
    t.advance(MINUTE);
    expect(await t.h.requestExtraConfirmation(input, meta())).toEqual(first);
    const asked = extraLinks(t);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    expect(asked[0]).toMatchObject({ refType: "order", amountCents: 200 });
    expect(t.order(d.draftId).overCap?.payBy?.toISOString()).toBe(payBy);
  });

  for (const [name, moveOn] of [
    [
      "the extra paid",
      async (t: T, d: Drafted) => {
        await t.deliver(authSecurityEvents["pin.verified"], {
          userId: USER,
          linkId: "00000000-0000-7000-8000-000000000077",
          approvalId: APPROVAL,
          refType: "order",
          refId: d.draftId,
          amountCents: 200,
          summaryHash: overCap(t).extraSummaryHash,
        });
        expect(t.order(d.draftId).overCap?.extraPaid).toBe(true);
      },
    ],
    [
      "switched to pickup",
      async (t: T, d: Drafted) => {
        await t.h.chooseOverCapOption(
          { orderId: d.draftId, userId: USER, choice: "pickup", idempotencyKey: key() },
          meta(),
        );
        expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
      },
    ],
    [
      "cancelled",
      async (t: T, d: Drafted) => {
        await t.h.chooseOverCapOption(
          { orderId: d.draftId, userId: USER, choice: "cancel", idempotencyKey: key() },
          meta(),
        );
        expect(t.order(d.draftId).status).toBe("CANCELLED");
      },
    ],
    [
      "past its payBy",
      (t: T, d: Drafted) => {
        t.advance(must(t.order(d.draftId).overCap?.payBy).getTime() - t.now());
        return Promise.resolve();
      },
    ],
    [
      "another extra summary on the row",
      (t: T, d: Drafted) => {
        must(t.order(d.draftId).overCap).extraSummaryHash = "1".repeat(64);
        return Promise.resolve();
      },
    ],
  ] as const) {
    it(`moved on (${name}): INVALID_TRANSITION, no new link asked`, async () => {
      const t = setup();
      const d = await choice(t);
      const input = yes(t, d);
      await t.h.requestExtraConfirmation(input, meta());
      await moveOn(t, d);
      expect((await refusal(t.h.requestExtraConfirmation(input, meta()))).code).toBe(
        "INVALID_TRANSITION",
      );
      expect(extraLinks(t)).toHaveLength(1);
    });
  }

  it("auth-security will not re-key it: INVALID_TRANSITION, nothing changed", async () => {
    const t = setup();
    const d = await choice(t);
    const input = yes(t, d);
    await t.h.requestExtraConfirmation(input, meta());
    const row = JSON.stringify(t.order(d.draftId));
    t.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await refusal(t.h.requestExtraConfirmation(input, meta()))).code).toBe(
      "INVALID_TRANSITION",
    );
    expect(JSON.stringify(t.order(d.draftId))).toBe(row);
  });

  it("by link: the wallet's LINK_EXPIRED on a repeat is INVALID_TRANSITION, nothing changed", async () => {
    const t = setup();
    const d = await choice(t, true);
    const input = yes(t, d);
    const first = (await t.h.requestExtraConfirmation(input, meta())) as Record<string, unknown>;
    expect(first["payLinkUrl"]).toBe(FAKE_PAY_URL);
    expectNoLinkStored(t);
    const row = JSON.stringify(t.order(d.draftId));
    t.fakes.wallet.failNext("createPaymentLink", { code: "LINK_EXPIRED" });
    expect((await refusal(t.h.requestExtraConfirmation(input, meta()))).code).toBe(
      "INVALID_TRANSITION",
    );
    expect(JSON.stringify(t.order(d.draftId))).toBe(row);
    // The same input as the first, the part delivery_extra.
    const asked = t
      .calls(t.fakes.wallet, "createPaymentLink")
      .filter((c) => c["part"] === "delivery_extra");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
  });

  it("a failure on a repeat: UNAVAILABLE, nothing changed", async () => {
    const t = setup();
    const d = await choice(t);
    const input = yes(t, d);
    const first = await t.h.requestExtraConfirmation(input, meta());
    const row = JSON.stringify(t.order(d.draftId));
    t.fakes.auth.failNext("createSecureLink", { code: "UNAVAILABLE" });
    expect((await refusal(t.h.requestExtraConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(JSON.stringify(t.order(d.draftId))).toBe(row);
    // An unknown outcome holds the key's mint lease to its end (D-164 amended): wait it out.
    t.advance(LEASE_MS);
    expect(await t.h.requestExtraConfirmation(input, meta())).toEqual(first);
  });

  it("an answer stored before D-164 with a URL in it is never answered", async () => {
    const t = setup();
    const d = await choice(t);
    const input = yes(t, d);
    await t.h.requestExtraConfirmation(input, meta());
    storeOldAnswer(t, "requestExtraConfirmation", input.idempotencyKey);
    const again = await t.h.requestExtraConfirmation(input, meta());
    expect(JSON.stringify(again)).not.toContain("old.example.test");
  });

  it("no late mint: answered by another call before this one mints: UNAVAILABLE, no link asked", async () => {
    const t = setup();
    const d = await choice(t);
    const input = yes(t, d);
    answeredMeanwhile(t, "requestExtraConfirmation", input);
    expect((await refusal(t.h.requestExtraConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(extraLinks(t)).toHaveLength(0);
    expect(t.order(d.draftId).overCap?.payBy).toBeUndefined();
  });

  it("answered by another call while this one minted: UNAVAILABLE at the commit", async () => {
    const t = setup();
    const d = await choice(t, true);
    const input = yes(t, d);
    await answeredAtMint(t, "requestExtraConfirmation", input);
    expect((await refusal(t.h.requestExtraConfirmation(input, meta()))).code).toBe("UNAVAILABLE");
    expect(t.order(d.draftId).overCap?.payBy).toBeUndefined();
  });
});

/**
 * D-164, amended 2026-12-07 (the owner: "Fix it now"): only one call at a time mints a link for a
 * confirm key. A call holds a short lease on the key (a row of the key table under its own method
 * name) from before its mint until it answers or fails; a call that finds another holder's live
 * lease mints nothing and answers UNAVAILABLE. The lease outlasts the slowest mint, and a crashed
 * holder's simply expires. The same rows on the real store: test/pg, and pgTAP 29.
 */
describe("the mint lease (D-164, amended): one mint at a time per link", () => {
  const OTHER_HOLDER_HASH = "e".repeat(64);
  type Input = Record<string, unknown> & { idempotencyKey: string };
  interface Case {
    name: string;
    method: string;
    /** The service that mints this case's link: auth-security (PIN) or the wallet (pay link). */
    fake: "auth" | "wallet";
    /** The last step before the lease is taken, to hold a call there (pricing, the slot, settings). */
    beforeLease: "catalogue" | "slot" | "settings";
    /** Ready for a first YES: its input, the call, and the link's own key (the lease's). */
    ready: (
      t: T,
    ) => Promise<{ input: Input; call: (input: Input) => Promise<unknown>; lease: string }>;
  }
  const orderYes = (t: T, d: { draftId: string; summaryHash: string }) => ({
    input: { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
    call: (input: Input) => t.h.requestConfirmation(input, meta()),
    lease: `${d.draftId}:order:${d.summaryHash}`,
  });
  const extraYes = (t: T, d: Drafted) => ({
    input: {
      orderId: d.draftId,
      userId: USER,
      summaryHash: overCap(t).extraSummaryHash,
      idempotencyKey: key("extra"),
    },
    call: (input: Input) => t.h.requestExtraConfirmation(input, meta()),
    lease: `${d.draftId}:delivery_extra:${overCap(t).extraSummaryHash}`,
  });
  const CASES: Case[] = [
    {
      name: "an order by PIN",
      beforeLease: "catalogue",
      method: "requestConfirmation",
      fake: "auth",
      ready: async (t) => orderYes(t, await draft(t, { fulfilment: "pickup" })),
    },
    {
      name: "an order by payment link",
      beforeLease: "catalogue",
      method: "requestConfirmation",
      fake: "wallet",
      ready: async (t) => {
        t.control.card = undefined;
        return orderYes(t, await draft(t, { fulfilment: "pickup" }));
      },
    },
    {
      name: "a booking",
      beforeLease: "slot",
      method: "requestBookingConfirmation",
      fake: "wallet",
      ready: async (t) => {
        const d = await bookingDraft(t);
        return {
          input: { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
          call: (input: Input) => t.h.requestBookingConfirmation(input, meta()),
          lease: `${d.draftId}:order:${d.summaryHash}`,
        };
      },
    },
    {
      name: "the over-cap extra by PIN",
      beforeLease: "settings",
      method: "requestExtraConfirmation",
      fake: "auth",
      ready: async (t) => extraYes(t, await choice(t)),
    },
    {
      name: "the over-cap extra by payment link",
      beforeLease: "settings",
      method: "requestExtraConfirmation",
      fake: "wallet",
      ready: async (t) => extraYes(t, await choice(t, true)),
    },
  ];

  /**
   * Holds the next mint of `fake` in flight (auth-security's PIN link or the wallet's payment link)
   * until `open()`; counts every mint asked for from now on.
   */
  function holdNextMint(t: T, fake: "auth" | "wallet") {
    const stub = t.fakes[fake].stub;
    const name = fake === "auth" ? "createSecureLink" : "createPaymentLink";
    const original = must(stub[name]);
    let asked = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => {
      reached = resolve;
    });
    stub[name] = async (input, meta) => {
      asked += 1;
      if (asked === 1) {
        reached();
        await gate;
      }
      return original(input, meta);
    };
    return {
      inFlight,
      open: () => {
        open();
      },
      asked: () => asked,
    };
  }
  /** Holds the next call of the step before the lease (`Case.beforeLease`) until `open()`. */
  function holdBeforeLease(t: T, step: Case["beforeLease"]) {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let first = true;
    const once = async () => {
      if (!first) return;
      first = false;
      reached();
      await gate;
    };
    if (step === "settings") {
      const original = t.deps.settings;
      (t.deps as { settings: typeof original }).settings = async () => {
        await once();
        return original();
      };
    } else {
      const stub = step === "catalogue" ? t.fakes.catalogue.stub : t.fakes.vendors.stub;
      const name = step === "catalogue" ? "getProducts" : "holdSlot";
      const original = must(stub[name]);
      stub[name] = async (input, m) => {
        await once();
        return original(input, m);
      };
    }
    return {
      held,
      open: () => {
        open();
      },
    };
  }
  /** Mints asked for from now on, none held. */
  const countMints = (t: T, fake: "auth" | "wallet") => {
    const held = holdNextMint(t, fake);
    held.open();
    return held.asked;
  };

  /** Counts the mints of `fake` from now on; `called(n)` settles once the n-th has started. */
  function watchMints(t: T, fake: "auth" | "wallet") {
    const stub = t.fakes[fake].stub;
    const name = fake === "auth" ? "createSecureLink" : "createPaymentLink";
    const original = must(stub[name]);
    let asked = 0;
    const waiting: { n: number; go: () => void }[] = [];
    stub[name] = (input, m) => {
      asked += 1;
      for (const w of waiting) if (w.n === asked) w.go();
      return original(input, m);
    };
    return {
      asked: () => asked,
      called: (n: number) =>
        asked >= n
          ? Promise.resolve()
          : new Promise<void>((go) => {
              waiting.push({ n, go });
            }),
    };
  }
  /**
   * Outcomes after which a mint may still land downstream (D-164 amended, review M4): no answer at
   * all, or the wallet's UNAVAILABLE (its own calls to Stripe and auth-security may still be in
   * flight). auth-security's own UNAVAILABLE is an answer: nothing of that try is still running.
   */
  const unknownOutcomes = (fake: "auth" | "wallet"): InjectedFailure[] =>
    fake === "wallet"
      ? ["timeout", "transport", { code: "UNAVAILABLE" }]
      : ["timeout", "transport"];
  /** The next mint fails so (one try: a mint is never retried inside a call, D-164 amended). */
  function failMint(t: T, fake: "auth" | "wallet", failure: InjectedFailure) {
    if (fake === "auth") t.fakes.auth.failNext("createSecureLink", failure);
    else t.fakes.wallet.failNext("createPaymentLink", failure);
  }
  /** The calls the fake itself saw for the mint. */
  const fakeMints = (t: T, fake: "auth" | "wallet") =>
    fake === "auth"
      ? t.calls(t.fakes.auth, "createSecureLink").length
      : t.calls(t.fakes.wallet, "createPaymentLink").length;

  /** The leases left in the key table: `[mintLease:<link key>, holder hash]`. */
  const leases = (t: T) =>
    [...t.memory.state.keyed]
      .filter(([k]) => k.startsWith("mintLease:"))
      .map(([k, row]) => [k, row.requestHash]);
  /** Another call's live lease on a link, as its acquisition wrote it (its holder only hashed). */
  function plantLease(t: T, lease: string, untilMs: number) {
    t.memory.state.keyed.set(`mintLease:${lease}`, {
      requestHash: OTHER_HOLDER_HASH,
      response: { until: new Date(untilMs).toISOString() },
      createdAt: new Date(t.now()),
    });
  }

  for (const c of CASES) {
    describe(c.name, () => {
      it("two first YESes with one key at once: the second mints nothing and answers UNAVAILABLE; the first answers its link, then lets go", async () => {
        const t = setup();
        const { input, call } = await c.ready(t);
        const mint = holdNextMint(t, c.fake);
        const first = call(input);
        try {
          await mint.inFlight;
          expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
          expect(mint.asked()).toBe(1);
        } finally {
          mint.open();
        }
        expect(await first).toMatchObject({ status: "AWAITING_PAYMENT" });
        expect(leases(t)).toEqual([]);
        // Let go once answered: a repeat mints again.
        await call(input);
        expect(mint.asked()).toBe(2);
      });

      it("two repeats with one key at once: the second mints nothing and answers UNAVAILABLE; the first answers the link", async () => {
        const t = setup();
        const { input, call } = await c.ready(t);
        const answer = await call(input);
        const mint = holdNextMint(t, c.fake);
        const again = call(input);
        try {
          await mint.inFlight;
          expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
          expect(mint.asked()).toBe(1);
        } finally {
          mint.open();
        }
        expect(await again).toEqual(answer);
        expect(leases(t)).toEqual([]);
        expect(await call(input)).toEqual(answer);
        expect(mint.asked()).toBe(2);
      });

      it("two first YESes for the same summary under different confirm keys at once (the agent's and Meta Muse's): the second mints nothing and answers UNAVAILABLE while the first holds the link's lease", async () => {
        const t = setup();
        const { input, call } = await c.ready(t);
        const other = { ...input, idempotencyKey: key("other-door") };
        const mint = holdNextMint(t, c.fake);
        const first = call(input);
        try {
          await mint.inFlight;
          expect((await refusal(call(other))).code).toBe("UNAVAILABLE");
          expect(mint.asked()).toBe(1);
        } finally {
          mint.open();
        }
        expect(await first).toMatchObject({ status: "AWAITING_PAYMENT" });
        // Its link answered, the other key's YES never mints it again: the payment has moved on.
        expect((await refusal(call(other))).code).toBe("INVALID_TRANSITION");
        expect(mint.asked()).toBe(1);
        expect(leases(t)).toEqual([]);
      });

      it("a first YES under another key that passed its checks before the first answered and takes the lease after it: mints nothing, INVALID_TRANSITION", async () => {
        const t = setup();
        const { input, call } = await c.ready(t);
        const other = { ...input, idempotencyKey: key("other-door") };
        const pause = holdBeforeLease(t, c.beforeLease);
        const late = refusal(call(other));
        await pause.held;
        const mints = countMints(t, c.fake);
        expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
        expect(mints()).toBe(1);
        pause.open();
        expect((await late).code).toBe("INVALID_TRANSITION");
        expect(mints()).toBe(1);
        expect(leases(t)).toEqual([]);
      });

      it("another call's live lease: UNAVAILABLE, nothing minted, its lease kept; once it expires it is taken over", async () => {
        const t = setup();
        const { input, call, lease } = await c.ready(t);
        const mints = countMints(t, c.fake);
        plantLease(t, lease, t.now() + LEASE_MS);
        expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
        t.advance(LEASE_MS - 1);
        expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
        expect(mints()).toBe(0);
        expect(leases(t)).toEqual([[`mintLease:${lease}`, OTHER_HOLDER_HASH]]);
        // A crashed holder's lease ends at its `until`: taken over, minted, and none left after.
        t.advance(1);
        expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
        expect(mints()).toBe(1);
        expect(leases(t)).toEqual([]);
      });

      it("a lease lost while minting (ours expired, another call took it): UNAVAILABLE, and the other's lease is never let go", async () => {
        const t = setup();
        const { input, call, lease } = await c.ready(t);
        await call(input);
        const mint = holdNextMint(t, c.fake);
        const again = call(input);
        await mint.inFlight;
        t.advance(LEASE_MS);
        plantLease(t, lease, t.now() + LEASE_MS);
        mint.open();
        expect((await refusal(again)).code).toBe("UNAVAILABLE");
        expect(leases(t)).toEqual([[`mintLease:${lease}`, OTHER_HOLDER_HASH]]);
      });

      it("an unknown outcome (the one try timed out, a broken connection, UNAVAILABLE) is never retried and holds the lease to its end, a first YES's and a repeat's: within LEASE_MS the next call mints nothing; after, it mints", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          for (const failure of unknownOutcomes(c.fake)) {
            for (const repeat of [false, true]) {
              const t = setup();
              const { input, call } = await c.ready(t);
              if (repeat) await call(input);
              const mints = watchMints(t, c.fake);
              const seen = fakeMints(t, c.fake);
              failMint(t, c.fake, failure);
              const failed = refusal(call(input));
              if (failure === "timeout") {
                // The one try waits MINT_TIMEOUT_MS for an answer that never comes.
                await mints.called(1);
                await vi.advanceTimersByTimeAsync(MINT_TIMEOUT_MS);
              }
              expect(
                (await failed).code,
                `${JSON.stringify(failure)} repeat=${String(repeat)}`,
              ).toBe("UNAVAILABLE");
              // Exactly one try reached the service: never a retry inside the call.
              expect(mints.asked()).toBe(1);
              expect(fakeMints(t, c.fake)).toBe(seen + 1);
              // Held: the mint may still land downstream.
              expect(leases(t)).toHaveLength(1);
              t.advance(LEASE_MS - 1);
              expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
              expect(mints.asked()).toBe(1);
              t.advance(1);
              expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
              expect(mints.asked()).toBe(2);
              expect(leases(t)).toEqual([]);
            }
          }
        } finally {
          vi.useRealTimers();
        }
      });

      it("a known outcome lets go at once, a first YES's and a repeat's: a definite refusal, then the next call mints straight away", async () => {
        // A first YES refused for good with the key still usable: the same YES mints at once.
        const t = setup();
        const { input, call } = await c.ready(t);
        const mints = watchMints(t, c.fake);
        if (c.fake === "auth") {
          t.fakes.auth.failNext("createSecureLink", { code: "PIN_LOCKED" });
          expect((await refusal(call(input))).code).toBe("PIN_LOCKED");
        } else {
          t.fakes.wallet.failNext("createPaymentLink", { code: "FORBIDDEN" });
          expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
        }
        expect(leases(t)).toEqual([]);
        expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
        expect(mints.asked()).toBe(2);
        // A repeat whose link can no longer be minted: INVALID_TRANSITION, let go at once.
        if (c.fake === "auth") {
          t.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
        } else {
          t.fakes.wallet.failNext("createPaymentLink", { code: "LINK_EXPIRED" });
        }
        expect((await refusal(call(input))).code).toBe("INVALID_TRANSITION");
        expect(leases(t)).toEqual([]);
        expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
        expect(mints.asked()).toBe(4);

        // A first YES whose link under the summary's key can no longer be minted: SUMMARY_CHANGED.
        const u = setup();
        const terminal = await c.ready(u);
        if (c.fake === "auth") {
          u.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
        } else {
          u.fakes.wallet.failNext("createPaymentLink", { code: "LINK_EXPIRED" });
        }
        expect((await refusal(terminal.call(terminal.input))).code).toBe("SUMMARY_CHANGED");
        expect(leases(u)).toEqual([]);
      });
    });
  }

  it("auth-security's own UNAVAILABLE is a known outcome (an answer): let go at once, a first YES's and a repeat's", async () => {
    for (const c of CASES.filter((x) => x.fake === "auth")) {
      const t = setup();
      const { input, call } = await c.ready(t);
      const mints = countMints(t, "auth");
      t.fakes.auth.failNext("createSecureLink", { code: "UNAVAILABLE" });
      expect((await refusal(call(input))).code, c.name).toBe("UNAVAILABLE");
      expect(leases(t)).toEqual([]);
      expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
      t.fakes.auth.failNext("createSecureLink", { code: "UNAVAILABLE" });
      expect((await refusal(call(input))).code, c.name).toBe("UNAVAILABLE");
      expect(leases(t)).toEqual([]);
      expect(await call(input)).toMatchObject({ status: "AWAITING_PAYMENT" });
      expect(mints()).toBe(4);
    }
  });

  it("what holds the lease after a failed mint: the sdk's unknown outcome from either service and the wallet's UNAVAILABLE; auth-security's UNAVAILABLE, a definite refusal, our own refusal or a local error lets go", async () => {
    const auth = authSecurityMethods.createSecureLink.id;
    const wallet = walletPaymentsMethods.createPaymentLink.id;
    for (const [error, held] of [
      [new RpcOutcomeUnknownError(auth, "k"), true],
      [new RpcOutcomeUnknownError(wallet, "k"), true],
      [new RpcError(wallet, "UNAVAILABLE", 503), true],
      [new RpcError(auth, "UNAVAILABLE", 503), false],
      [new RpcError(auth, "IDEMPOTENCY_KEY_REUSED", 409), false],
      [new RpcError(wallet, "LINK_EXPIRED", 410), false],
      [refuse("SUMMARY_CHANGED"), false],
      [refuse("UNAVAILABLE"), false],
      [new Error("a local failure, before or after the mint (the database)"), false],
    ] as const) {
      const t = setup();
      const k = {
        method: "requestConfirmation",
        key: key("k"),
        hash: "a".repeat(64),
        now: t.now,
        recorded: false,
      };
      const link = linkKey("00000000-0000-7000-8000-0000000000aa", "order", "a".repeat(64));
      await expect(underLease(t.deps, k, { link }, () => Promise.reject(error))).rejects.toBe(
        error,
      );
      expect(leases(t), error.message).toHaveLength(held ? 1 : 0);
    }
  });

  it("a release that fails on the success path answers UNAVAILABLE (whether the lease was still ours cannot be known); the lease ends at its until, then a repeat answers the link", async () => {
    const t = setup();
    const { input, call } = await must(CASES[0]).ready(t);
    const inner = t.deps.store;
    let failRelease = true;
    (t.deps as { store: Store }).store = {
      tx: (actor, work, access) =>
        inner.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              releaseLease: (...args) =>
                failRelease ? Promise.reject(new Error("the database")) : tx.releaseLease(...args),
            }),
          access,
        ),
    };
    expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
    failRelease = false;
    // The answer was recorded; the lease stays to its end.
    expect(t.order(String(input["draftId"])).status).toBe("AWAITING_PAYMENT");
    expect(leases(t)).toHaveLength(1);
    expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
    t.advance(LEASE_MS);
    expect(await call(input)).toMatchObject({
      status: "AWAITING_PAYMENT",
      pinLinkUrl: FAKE_PIN_URL,
    });
  });

  it("the over-cap extra reads its settings before the lease: a settings failure mints nothing and leaves no lease", async () => {
    for (const link of [false, true]) {
      const t = setup();
      const { input, call } = extraYes(t, await choice(t, link));
      const mints = countMints(t, link ? "wallet" : "auth");
      (t.deps as { settings: unknown }).settings = () => Promise.reject(new Error("settings"));
      expect((await refusal(call(input))).code).toBe("UNAVAILABLE");
      expect(mints()).toBe(0);
      expect(leases(t)).toEqual([]);
    }
  });

  it("let go after every other failure of a first YES: a refusal, the summary closed, the check at the commit", async () => {
    const t = setup();
    const c = must(CASES[0]);
    const locked = await c.ready(t);
    t.fakes.auth.failNext("createSecureLink", { code: "PIN_LOCKED" });
    expect((await refusal(locked.call(locked.input))).code).toBe("PIN_LOCKED");
    expect(leases(t)).toEqual([]);

    const changed = await c.ready(t);
    const mint = holdNextMint(t, "auth");
    const answer = changed.call(changed.input);
    await mint.inFlight;
    t.order(String(changed.input["draftId"])).summaryHash = "1".repeat(64);
    mint.open();
    expect((await refusal(answer)).code).toBe("SUMMARY_CHANGED");
    expect(leases(t)).toEqual([]);
  });

  it("while held, the lease names its holder only by a hash and ends LEASE_MS from its taking (the store's clock)", async () => {
    const t = setup();
    const { input, call, lease } = await must(CASES[0]).ready(t);
    const mint = holdNextMint(t, "auth");
    const first = call(input);
    await mint.inFlight;
    const row = must(t.memory.state.keyed.get(`mintLease:${lease}`));
    mint.open();
    await first;
    expect(row.response).toEqual({ until: new Date(t.now() + LEASE_MS).toISOString() });
    expect(row.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.createdAt.getTime()).toBe(t.now());
  });

  it("LEASE_MS outlasts the slowest downstream work a mint can set off, with a margin (review M1)", () => {
    // A transaction of n statements in the wallet or auth-security: connect, then begin, set the
    // actor, the n statements and commit, each bounded only by its client's timeout.
    const tx = (n: number) => PEER_CONNECT_MS + (n + 3) * PEER_QUERY_MS;
    // After our lease row: a first YES's two checks (its confirm key, the ref's state), our commit.
    const ours = 3 * ORDERS_QUERY_MS;
    const payLink =
      tx(1) + // the wallet's keyed read
      tx(3) + // its prepare: the holds and both parts' links
      2 * tx(1) +
      STRIPE_MS + // closing a replaced link: two transactions and Stripe's cancel
      STRIPE_MS + // the PaymentIntent
      (WALLET_AUTH_TRIES - 1) * (SDK_WRITE_MS + SDK_FIRST_BACKOFF_MS) + // its earlier tries time out
      tx(3); // auth-security's link transaction for the last try
    const pinLink = tx(6); // auth-security's PIN link transaction (our one try)
    const worst = ours + Math.max(payLink, pinLink);
    expect(worst).toBe(180_000);
    expect(LEASE_MARGIN_MS).toBeGreaterThanOrEqual(30_000);
    expect(LEASE_MS).toBeGreaterThanOrEqual(worst + LEASE_MARGIN_MS);
    // Our own client gives up long before.
    expect(LEASE_MS).toBeGreaterThan(MINT_TIMEOUT_MS);
  });

  it("the budget's figures are the sdk's and the other services' own (a drift alarm: a change there must be met here)", () => {
    expect(SDK_FIRST_BACKOFF_MS).toBe(backoffMs(0, () => 1));
    // The wallet sends createSecureLink once, with retry "never" (review M2, closed 2026-12-08).
    expect(WALLET_AUTH_TRIES).toBe(
      retryPolicy(authSecurityMethods.createSecureLink, "never").retries + 1,
    );
    expect(retryPolicy(authSecurityMethods.createSecureLink, "never").retries).toBe(0);
    expect(sdkClientSource).toContain("(runtime.options.timeoutMs?.write ?? 10_000)");
    expect(SDK_WRITE_MS).toBe(10_000);
    expect(walletAuthSource).toContain(
      '.createSecureLink({ purpose: "pay_link", ...input }, { correlationId, retry: "never" })',
    );
    expect(walletStripeSource).toContain("const TIMEOUT_MS = 10_000;");
    expect(STRIPE_MS).toBe(10_000);
    for (const source of [walletDbSource, authDbSource]) {
      expect(source).toContain("connectionTimeoutMillis: 5_000,");
      expect(source).toContain("query_timeout: 5_000,");
      expect(source).not.toMatch(/statement_timeout|lock_timeout/);
    }
    expect([PEER_CONNECT_MS, PEER_QUERY_MS]).toEqual([5_000, 5_000]);
    expect(ordersDbSource).toContain("query_timeout: 5_000,");
    expect(ORDERS_QUERY_MS).toBe(5_000);
  });

  it("every mint is one try bounded by MINT_TIMEOUT_MS: never retried inside a call", async () => {
    const seen: unknown[] = [];
    for (const c of CASES) {
      const t = setup();
      for (const [client, name] of [
        [t.deps.clients.auth, "createSecureLink"],
        [t.deps.clients.wallet, "createPaymentLink"],
      ] as const) {
        const target = client as unknown as Record<string, (i: unknown, o: unknown) => unknown>;
        const original = must(target[name]);
        target[name] = (input, options) => {
          seen.push(options);
          return original(input, options);
        };
      }
      const { input, call } = await c.ready(t);
      // A first YES and a repeat.
      await call(input);
      await call(input);
    }
    expect(seen.length).toBeGreaterThanOrEqual(10);
    for (const options of seen) {
      expect(options).toMatchObject({ timeoutMs: MINT_TIMEOUT_MS, retry: "never" });
    }
  });
});
