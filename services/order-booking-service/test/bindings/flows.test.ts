import type { Envelope } from "@heydovo/contracts";
import {
  deliveryServiceMethods,
  orderBookingMcpMethods,
  orderBookingMethods,
  walletPaymentsEvents,
  USER_AGENT_ENTRYPOINT,
  userServiceMethods,
} from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { hyperdriveConnect, postgresStore, withActor } from "../../src/db";
import { AUTO_READY_AFTER_MS } from "../../src/auto";
import { pickupStoreContact } from "../../src/deps";
import worker, { boundClients } from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import type { OrderRow, Store } from "../../src/store";
import {
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  must,
  PALM,
  PLANTAIN,
  pinVerified,
  preparing,
  refusal,
  setup,
  staff,
  STAFF_A,
  STAFF_B,
  USER,
  VENDOR,
  ADDRESS_ID,
} from "../helpers";
import type { DraftOut } from "../helpers";

// seed.sql (D-136): a store with no public phone, its product, and a WhatsApp-only customer.
const QUIET = "00000000-0000-7000-8000-0000000000b4";
const QUIET_OIL = "00000000-0000-7000-8000-0000000000d4";
const WA_USER = "00000000-0000-7000-8000-0000000000a2";
const WA_ADDRESS = "00000000-0000-7000-8000-0000000000c2";

/**
 * The order flows end to end on the real store (Postgres through Hyperdrive as svc_orders_app),
 * calling the merged services as their real Workers on this Worker's bindings: auth-security-service
 * (the spend allowance and the PIN link), vendor-service (the store and its public phone, seeded by
 * test/bindings/seed.sql), user-service (the customer's delivery address, first name and phone;
 * D-131, D-133) and delivery-service.
 * catalogue-quotes-service (live prices and stock of seed.sql's products) is its real Worker too.
 * wallet-payments-service is its real Worker on Stripe's test mode in the pay-by-link flow (the
 * deployed Worker's only plan: its Vault stand-in says no saved card).
 * Stand-ins, each for a reason:
 * - the wallet in the PIN-hold flows (`real()`): a real hold needs a card saved in the Vault and a
 *   PIN approval, and nothing on this Worker can tell yet that a card is saved (no contract method;
 *   CLAUDE.md "Fakes in use"), so those flows read back test/helpers.ts's wallet fake; the tax
 *   rates are test/helpers.ts's ([CONFIRM accountant]);
 * - the events other services send (`pin.verified`, the courier's) are built here, as their
 *   producers would send them (no queue consumer is bound yet).
 * Uber Direct only in its sandbox, with the Test app's TEST_UBER_DIRECT_* keys; without them the delivery flow is
 * skipped and says so (the real delivery-service then quotes nothing). The courier it books is
 * Uber's robo courier, and the test cancels it.
 */
const SANDBOX = (env as unknown as Record<string, unknown>)["UBER_SANDBOX"] === "1";
const STRIPE = (env as unknown as Record<string, unknown>)["STRIPE_SANDBOX"] === "1";
const SYSTEM = { kind: "system" } as const;

function real() {
  const t = setup();
  const connect = hyperdriveConnect(env.HYPERDRIVE);
  const store = postgresStore(connect);
  (t.deps as { store: Store }).store = store;
  // Every real client but the wallet: these flows hold by PIN (see above).
  const clients = { ...boundClients(env), wallet: t.deps.clients.wallet };
  Object.assign(t.deps.clients, clients);
  (t.deps as { storeContact: unknown }).storeContact = pickupStoreContact(clients.vendors);
  return {
    ...t,
    row: async (id: string): Promise<OrderRow> =>
      must(await store.tx(SYSTEM, (tx) => tx.order(id))),
    statuses: async (id: string) =>
      (await store.tx(SYSTEM, (tx) => tx.statusEvents("order", id))).map((e) => e.to),
    /** This order's events in the outbox, oldest first. */
    outbox: (id: string, type?: string) =>
      withActor(connect, SYSTEM, async (db) =>
        (
          await db.query(
            `select envelope from orders.outbox where envelope->'data'->>'orderId' = $1
             and ($2::text is null or type = $2) order by id`,
            [id, type ?? null],
          )
        ).rows.map((r) => (r as { envelope: Envelope }).envelope),
      ),
    sql: (text: string, values: unknown[]) =>
      withActor(connect, SYSTEM, async (db) => (await db.query(text, values)).rows),
  };
}
type R = ReturnType<typeof real>;

const accept = (t: R, ref: string) =>
  t.h.accept({ ref, actor: staff(), idempotencyKey: key("accept") }, meta());

const SWEEP = "00000000-0000-7000-8000-000000000099";
const allDone = (row: OrderRow) => row.settlements.every((s) => s.done === true);

describe("pickup, from the summary to the hand-over (real store, auth and vendor Workers)", () => {
  it("summary, PIN link, confirmed, accepted, ready, collected and charged once", async () => {
    const t = real();
    const d = await draft(t, { fulfilment: "pickup" });
    // Priced against vendor-service's own store (seed.sql): approved, pickup on.
    expect(d).toMatchObject({
      status: "SUMMARY_SHOWN",
      paymentPlan: { walletCents: d.totals.totalCents, linkCents: 0 },
    });
    const link = (await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
      meta(),
    )) as { pinLinkUrl: string };
    // A real PIN link from auth-security-service (its OrderBookingApi), after its allowance check.
    expect(link.pinLinkUrl).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]+$/);
    await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
    await accept(t, d.ref);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());

    // The pickup code leaves only in `order.ready`; it is stored nowhere else, never logged.
    const [ready] = await t.outbox(d.draftId, "order.ready");
    const code = must((ready?.data as { pickupCode?: string }).pickupCode);
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    const stored = [
      await t.row(d.draftId),
      (await t.outbox(d.draftId)).filter((e) => e.type !== "order.ready"),
      await t.statuses(d.draftId),
      await t.sql("select response from orders.idempotency", []),
    ];
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(t.lines.join("\n")).not.toContain(code);

    await t.h.verifyPickupCode(
      { ref: d.ref, pickupCode: code, actor: staff(STAFF_B, "sms"), idempotencyKey: key() },
      meta(),
    );
    const done = await t.row(d.draftId);
    expect(done.status).toBe("COMPLETED");
    expect(done.pickupCodeHash).toBeUndefined();
    expect(allDone(done)).toBe(true);
    expect(await t.statuses(d.draftId)).toEqual([
      "DRAFT",
      "SUMMARY_SHOWN",
      "AWAITING_PAYMENT",
      "CONFIRMED",
      "ACCEPTED",
      "PREPARING",
      "READY_FOR_PICKUP",
      "COLLECTED",
      "COMPLETED",
    ]);
    // Stand-in (wallet not built): the one charge, with its splits.
    const captures = t.calls(t.fakes.wallet, "capture");
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      holdId: done.holdId,
      splits: {
        itemsSubtotalCents: 1997,
        commissionBps: 500,
        commissionCents: 100,
        serviceFeeCents: 250,
        deliveryFeeShownCents: 0,
      },
    });
    expect(await t.outbox(d.draftId, "order.collected")).toHaveLength(1);
    expect(await t.outbox(d.draftId, "order.completed")).toHaveLength(1);
    // Single use.
    const again = await refusal(
      t.h.verifyPickupCode(
        { ref: d.ref, pickupCode: code, actor: staff(), idempotencyKey: key() },
        meta(),
      ),
    );
    expect(again.code).toBe("INVALID_TRANSITION");
  });
});

/** auth-security's own rows (its role), for the D-164 tests below. */
const authDb = (text: string, values: unknown[]) =>
  withActor(
    hyperdriveConnect((env as unknown as Record<string, unknown>)["AUTH_DB"] as Hyperdrive),
    SYSTEM,
    async (db) => (await db.query(text, values)).rows,
    "write",
  );
/** A link's token: the last part of auth-security's URL (SECURE_LINK_BASE_URL + the token). */
const tokenOf = (url: string) => must(/\/l\/([A-Za-z0-9_-]{43})$/.exec(url)?.[1]);
const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
/** The links auth-security holds for a ref: one row per link, its token only as a hash. */
const linksOf = async (purpose: string, refId: string) =>
  (await authDb(
    `select token_hash, expires_at from authsec.secure_links
     where purpose = $1 and ref_id = $2::uuid`,
    [purpose, refId],
  )) as { token_hash: string; expires_at: Date }[];

describe("D-164: no link URL kept here, a repeat of the YES re-keys the PIN link (real auth-security Worker)", () => {
  async function yes(t: R) {
    const d = await draft(t, { fulfilment: "pickup" });
    const input = { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") };
    const first = (await t.h.requestConfirmation(input, meta())) as {
      pinLinkUrl: string;
      expiresAt: string;
    };
    return { d, input, first };
  }
  /** Everything this Worker keeps about the order, and its keyed answer. */
  const kept = async (t: R, orderId: string, idempotencyKey: string) =>
    JSON.stringify([
      await t.row(orderId),
      await t.outbox(orderId),
      await t.sql(
        "select to_status, reason from orders.status_events where ref_type = 'order' and ref_id = $1",
        [orderId],
      ),
      await t.sql("select response from orders.idempotency where idempotency_key = $1", [
        idempotencyKey,
      ]),
    ]);

  it("a repeat: another URL, the same expiry, one link whose hash is the new token's; neither token kept", async () => {
    const t = real();
    const { d, input, first } = await yes(t);
    const again = (await t.h.requestConfirmation(input, meta())) as typeof first;
    expect(again.pinLinkUrl).not.toBe(first.pinLinkUrl);
    expect(again.expiresAt).toBe(first.expiresAt);
    const links = await linksOf("pin_approve", d.draftId);
    expect(links).toHaveLength(1);
    expect(links[0]?.token_hash).toBe(await sha256(tokenOf(again.pinLinkUrl)));
    const stored = await kept(t, d.draftId, input.idempotencyKey);
    for (const url of [first.pinLinkUrl, again.pinLinkUrl]) {
      expect(stored).not.toContain(tokenOf(url));
    }
    expect(stored).not.toContain("pinLinkUrl");
    expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
    expect(await t.outbox(d.draftId, "order.awaiting_payment")).toHaveLength(1);
    expect(t.lines.join("\n")).not.toContain(tokenOf(again.pinLinkUrl));
  });

  it("a repeat once the link was used: INVALID_TRANSITION, the link not re-keyed, nothing changed", async () => {
    const t = real();
    const { d, input } = await yes(t);
    const used = (await authDb(
      `update authsec.secure_links set used_at = now()
       where purpose = 'pin_approve' and ref_id = $1::uuid and used_at is null returning token_hash`,
      [d.draftId],
    )) as { token_hash: string }[];
    expect(used).toHaveLength(1);
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("INVALID_TRANSITION");
    expect((await linksOf("pin_approve", d.draftId)).map((l) => l.token_hash)).toEqual([
      used[0]?.token_hash,
    ]);
    expect((await t.row(d.draftId)).status).toBe("AWAITING_PAYMENT");
    expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
  });

  it("D-164 amended: a first YES whose PIN link under the summary's key was since voided: SUMMARY_CHANGED, the order EXPIRED", async () => {
    const t = real();
    const d = await draft(t, { fulfilment: "pickup" });
    expect(d.paymentPlan.walletCents).toBeGreaterThan(0);
    // An earlier attempt that never committed: the link made under our key at the real Worker,
    // then voided (as a freeze or a newer link voids it; marked in auth-security's own table, its
    // own role). Its URL never reached the customer, so voiding or expiry is how this happens.
    await t.deps.clients.auth.createSecureLink(
      {
        purpose: "pin_approve",
        userId: USER,
        refType: "order",
        refId: d.draftId,
        amountCents: d.paymentPlan.walletCents,
        summaryHash: d.summaryHash,
        idempotencyKey: `${d.draftId}:order:pin:${d.summaryHash}`,
      },
      meta(),
    );
    const used = await authDb(
      `update authsec.secure_links set used_at = now(), voided_at = now()
       where purpose = 'pin_approve' and ref_id = $1::uuid and used_at is null returning token_hash`,
      [d.draftId],
    );
    expect(used).toHaveLength(1);
    const yes = { draftId: d.draftId, summaryHash: d.summaryHash };
    const keys = [key("yes"), key("yes")];
    expect(
      (await refusal(t.h.requestConfirmation({ ...yes, idempotencyKey: keys[0] }, meta()))).code,
    ).toBe("SUMMARY_CHANGED");
    expect(
      await t.sql(
        "select to_status, reason from orders.status_events where ref_type = 'order' and ref_id = $1 order by id",
        [d.draftId],
      ),
    ).toEqual([
      { to_status: "DRAFT", reason: null },
      { to_status: "SUMMARY_SHOWN", reason: null },
      { to_status: "EXPIRED", reason: "link_expired" },
    ]);
    // The summary is past: another YES is INVALID_TRANSITION; the voided link was never re-keyed.
    expect(
      (await refusal(t.h.requestConfirmation({ ...yes, idempotencyKey: keys[1] }, meta()))).code,
    ).toBe("INVALID_TRANSITION");
    expect((await linksOf("pin_approve", d.draftId)).map((l) => l.token_hash)).toEqual(
      used.map((u) => (u as { token_hash: string }).token_hash),
    );
    // Nothing kept under either key: no answer, and the mint lease let go.
    expect(
      await t.sql("select method from orders.idempotency where idempotency_key = any($1::text[])", [
        keys,
      ]),
    ).toEqual([]);
  });

  it("a repeat after the order was confirmed: INVALID_TRANSITION, auth-security not asked", async () => {
    const t = real();
    const { d, input } = await yes(t);
    const before = (await linksOf("pin_approve", d.draftId)).map((l) => l.token_hash);
    await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
    expect((await t.row(d.draftId)).status).toBe("CONFIRMED");
    expect((await refusal(t.h.requestConfirmation(input, meta()))).code).toBe("INVALID_TRANSITION");
    expect((await linksOf("pin_approve", d.draftId)).map((l) => l.token_hash)).toEqual(before);
  });
});

describe("this Worker's own bundle, through its doors (D-131 item 2, D-138 item 1)", () => {
  const doors = env as unknown as Record<string, unknown>;
  const door = (binding: unknown) =>
    createRpcClient(orderBookingMethods, doors[binding as string] as never, {
      caller: "agent-orchestrator",
      methods: ["createDraft", "markSummaryShown", "requestConfirmation"],
      sleep: () => Promise.resolve(),
    });

  it("prices a draft with the unconfirmed staging rates (Ontario 13%), live prices from the catalogue", async () => {
    const d = await door("AGENT_DOOR").createDraft(
      {
        userId: USER,
        vendorId: VENDOR,
        items: [
          { productId: PALM, qty: 2 },
          { productId: PLANTAIN, qty: 1 },
        ],
        fulfilment: "pickup",
        idempotencyKey: key("draft"),
      },
      meta(),
    );
    // Groceries zero-rated; the chips (prepared_food) and the $2.50 fee at 13%, rounded per line.
    expect(d.totals).toEqual({
      itemsSubtotalCents: 1997,
      itemsTaxCents: 26,
      feesTaxCents: 33,
      taxCents: 59,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      totalCents: 2306,
    });
    // The bundle's Vault stand-in says no saved card: the whole total by payment link.
    expect(d.paymentPlan).toEqual({ walletCents: 0, linkCents: 2306 });
  });

  it("unmarked: refused at the agent's door; marked: let through; Meta Muse's door is closed", async () => {
    const d = await door("AGENT_DOOR").createDraft(
      {
        userId: USER,
        vendorId: VENDOR,
        items: [{ productId: PALM, qty: 1 }],
        fulfilment: "pickup",
        idempotencyKey: key("draft"),
      },
      meta(),
    );
    const ask = () =>
      refusal(
        door("AGENT_DOOR").requestConfirmation(
          { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
          meta(),
        ),
      );
    expect((await ask()).code).toBe("SUMMARY_CHANGED");
    await door("AGENT_DOOR").markSummaryShown(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("shown") },
      meta(),
    );
    // Meta Muse's door, in the connector's own shape, by the order's own customer: not built yet.
    const muse = createRpcClient(orderBookingMcpMethods, doors["MCP_DOOR"] as never, {
      caller: "mcp-connector-service",
      methods: ["requestConfirmation"],
      sleep: () => Promise.resolve(),
    });
    const asMuse = {
      userId: USER,
      clientId: uuidv7(),
      draftId: d.draftId,
      summaryHash: d.summaryHash,
    };
    expect(
      (await refusal(muse.requestConfirmation({ ...asMuse, idempotencyKey: key("m") }, meta())))
        .code,
    ).toBe("UNAVAILABLE");
    expect((await real().row(d.draftId)).status).toBe("SUMMARY_SHOWN");
    // Past the check, the wallet's real Worker makes the payment link (below, with Stripe); without
    // Stripe it cannot, and the YES fails closed with nothing changed.
    if (!STRIPE) {
      expect((await ask()).code).toBe("UNAVAILABLE");
      expect((await real().row(d.draftId)).status).toBe("SUMMARY_SHOWN");
    }
  });
});

// seed.sql: Fix-It (a trade) and its leak repair; slots 2, 3 and 4 days ahead (the 2-day one stays free).
const FIXIT_ID = "00000000-0000-7000-8000-0000000000b6";
const LEAK_ID = "00000000-0000-7000-8000-0000000000f6";
/** Fix-It's seeded slot `days` days ahead, as vendor-service offers it. */
async function slotIn(days: number) {
  const from = new Date();
  const { slots } = await boundClients(env).vendors.getAvailability(
    {
      vendorId: FIXIT_ID,
      range: {
        from: from.toISOString(),
        to: new Date(from.getTime() + 7 * 86_400_000).toISOString(),
      },
    },
    meta(),
  );
  const ahead = (s: { startsAt: string }) => (Date.parse(s.startsAt) - from.getTime()) / 86_400_000;
  return must(slots.find((s) => ahead(s) > days - 1 && ahead(s) <= days));
}
/** A wallet event about a booking, as the wallet's lane delivers it to this Worker's queue(). */
async function walletPaid(data: {
  userId: string;
  refId: string;
  amountCents: number;
}): Promise<string[]> {
  const envelope = buildEnvelope(
    walletPaymentsEvents["payment.succeeded"],
    {
      data: { ...data, refType: "booking", method: "link" },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: key("evt"),
    },
    Date.now,
  );
  const batch = createMessageBatch("heydovo-local-order-booking-service-from-wallet", [
    {
      id: "m0",
      timestamp: Date.now(),
      attempts: 1,
      body: JSON.parse(JSON.stringify(envelope)) as unknown,
    },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return (await getQueueResult(batch, ctx)).explicitAcks;
}
const bookingInput = (slot: { startsAt: string; endsAt: string }) => ({
  userId: USER,
  vendorId: FIXIT_ID,
  serviceId: LEAK_ID,
  slotStart: slot.startsAt,
  slotEnd: slot.endsAt,
  emergency: false,
  addressId: ADDRESS_ID,
  idempotencyKey: key("booking"),
});

describe(`pay by link through the real wallet Worker${STRIPE ? "" : " (Stripe skipped: no TEST_STRIPE_SECRET_KEY or TEST_STRIPE_KEY_FILE)"}`, () => {
  const doors = env as unknown as Record<string, unknown>;
  const agent = createRpcClient(orderBookingMethods, doors["AGENT_DOOR"] as never, {
    caller: "agent-orchestrator",
    methods: [
      "createDraft",
      "createBookingDraft",
      "markSummaryShown",
      "requestConfirmation",
      "requestBookingConfirmation",
      "getStatus",
      "accept",
      "markReady",
      "verifyPickupCode",
      "updateBookingStatus",
    ],
    sleep: () => Promise.resolve(),
  });
  /** Stripe's test API; the gate (test/bindings/stripe-gate.ts) puts the test key on it. */
  const stripe = async (path: string, method = "GET") => {
    const r = await fetch(`https://api.stripe.com${path}`, { method });
    expect(r.status).toBe(200);
    return await r.json<Record<string, unknown>>();
  };
  const hex = (bytes: ArrayBuffer) =>
    [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  /**
   * Stripe's `checkout.session.completed` for the session, signed as Stripe signs it with this
   * run's endpoint secret (Stripe has no API to pay a Checkout Session); the wallet checks it itself.
   */
  async function paidAtStripe(session: string, amountCents: number): Promise<Response> {
    const body = JSON.stringify({
      id: `evt_${uuidv7().replaceAll("-", "")}`,
      type: "checkout.session.completed",
      livemode: false,
      data: {
        object: {
          id: session,
          payment_status: "paid",
          payment_intent: `pi_${uuidv7().replaceAll("-", "")}`,
          amount_total: amountCents,
          currency: "cad",
        },
      },
    });
    const t = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(doors["STRIPE_TEST_WEBHOOK_SECRET"] as string),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const v1 = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
    return (doors["WALLET_WEBHOOK"] as Fetcher).fetch("https://wallet.test/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${v1}` },
      body,
    });
  }
  /** The wallet's own rows, read as its own role (it has no outbox publisher yet). */
  const wallet = (text: string, values: unknown[]) =>
    withActor(
      hyperdriveConnect(doors["WALLET_DB"] as Hyperdrive),
      SYSTEM,
      async (db) => (await db.query(text, values)).rows,
    );
  /** Events through this Worker's own queue consumer (src/index.ts), as Cloudflare Queues delivers them. */
  async function deliver(queue: string, events: unknown[]) {
    const batch = createMessageBatch(
      queue,
      events.map((body, n) => ({ id: `m${String(n)}`, timestamp: Date.now(), attempts: 1, body })),
    );
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    return getQueueResult(batch, ctx);
  }

  it.skipIf(!STRIPE)(
    "a YES through the agent's door to the hand-over: Stripe's link, paid, confirmed from the wallet's lane only, captured once",
    async () => {
      const t = real();
      const d = await agent.createDraft(
        {
          userId: USER,
          vendorId: VENDOR,
          items: [{ productId: PALM, qty: 1 }],
          fulfilment: "pickup",
          idempotencyKey: key("draft"),
        },
        meta(),
      );
      const shown = { draftId: d.draftId, summaryHash: d.summaryHash };
      await agent.markSummaryShown({ ...shown, idempotencyKey: key("shown") }, meta());
      const yes = { ...shown, idempotencyKey: key("yes") };
      const out = await agent.requestConfirmation(yes, meta());
      expect(out).toMatchObject({
        status: "AWAITING_PAYMENT",
        paymentPlan: { walletCents: 0, linkCents: d.totals.totalCents },
      });
      // D-164: the repeat mints the link again; in checkout mode the wallet answers its stored
      // Checkout URL, so the same answer.
      expect(await agent.requestConfirmation(yes, meta())).toEqual(out);
      const session = must(/cs_test_[A-Za-z0-9]+/.exec(must(out.payLinkUrl))?.[0]);
      try {
        // Stripe's own record: test mode, CAD, the total, for this order.
        expect(await stripe(`/v1/checkout/sessions/${session}`)).toMatchObject({
          livemode: false,
          currency: "cad",
          amount_total: d.totals.totalCents,
          status: "open",
          metadata: { purpose: "order_link", ref_type: "order", ref_id: d.draftId, user_id: USER },
        });

        // Paid: the wallet's real webhook holds the money and writes its two events.
        expect((await paidAtStripe(session, d.totals.totalCents)).status).toBe(200);
        const events = (
          (await wallet(
            `select envelope from wallet.outbox where envelope->'data'->>'refId' = $1 order by id`,
            [d.draftId],
          )) as { envelope: Envelope }[]
        ).map((r) => r.envelope);
        expect(events.map((e) => e.type)).toEqual(["payment.succeeded", "hold.created"]);

        // D-058: on the ordinary inbox they are refused (retried, then dead-lettered), nothing changes.
        const inbox = await deliver("heydovo-local-order-booking-service", events);
        expect(inbox.explicitAcks).toEqual([]);
        expect(inbox.retryMessages).toHaveLength(2);
        expect((await t.row(d.draftId)).status).toBe("AWAITING_PAYMENT");
        // From the wallet's lane: confirmed with the wallet's hold, and order.confirmed sent on.
        const lane = await deliver("heydovo-local-order-booking-service-from-wallet", events);
        expect(lane.explicitAcks.sort()).toEqual(["m0", "m1"]);
        const holdId = (events[1]?.data as { holdId: string }).holdId;
        expect(await t.row(d.draftId)).toMatchObject({ status: "CONFIRMED", holdId });
        expect(await t.outbox(d.draftId, "order.confirmed")).toEqual([]);
        // A redelivery is a duplicate: acked, nothing done twice.
        expect(
          (await deliver("heydovo-local-order-booking-service-from-wallet", events)).explicitAcks,
        ).toHaveLength(2);

        await agent.accept({ ref: d.ref, actor: staff(), idempotencyKey: key("accept") }, meta());
        await agent.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
        const [ready] = await t.outbox(d.draftId, "order.ready");
        const code = must((ready?.data as { pickupCode?: string }).pickupCode);
        await agent.verifyPickupCode(
          { ref: d.ref, pickupCode: code, actor: staff(STAFF_B, "sms"), idempotencyKey: key() },
          meta(),
        );
        const done = await t.row(d.draftId);
        expect(done.status).toBe("COMPLETED");
        expect(allDone(done)).toBe(true);
        // Charged once, at the wallet, for the hold the link paid.
        expect(
          await wallet("select status, kind, amount_cents from wallet.holds where ref_id = $1", [
            d.draftId,
          ]),
        ).toEqual([{ status: "captured", kind: "link", amount_cents: d.totals.totalCents }]);
      } finally {
        await stripe(`/v1/checkout/sessions/${session}/expire`, "POST");
      }
    },
  );
  it.skipIf(!STRIPE)(
    "a booking's YES through the agent's door: the slot held, Stripe's link, paid, BOOKED from the wallet's lane; then the pro on the way and a customer no-show charged once (D-179)",
    async () => {
      const t = real();
      const slot = await slotIn(4);
      const d = await agent.createBookingDraft(bookingInput(slot), meta());
      const shown = { draftId: d.draftId, summaryHash: d.summaryHash };
      await agent.markSummaryShown({ ...shown, idempotencyKey: key("shown") }, meta());
      const yes = { ...shown, idempotencyKey: key("yes") };
      const out = await agent.requestBookingConfirmation(yes, meta());
      expect(out).toMatchObject({
        status: "AWAITING_PAYMENT",
        paymentPlan: { walletCents: 0, linkCents: d.totals.totalCents },
      });
      // The real wallet accepted the booking's link with its summaryHash and slotEndsAt (D-152);
      // a repeat mints it again (D-164), the same Checkout URL in checkout mode.
      expect(await agent.requestBookingConfirmation(yes, meta())).toEqual(out);
      const session = must(/cs_test_[A-Za-z0-9]+/.exec(must(out.payLinkUrl))?.[0]);
      try {
        expect(await stripe(`/v1/checkout/sessions/${session}`)).toMatchObject({
          livemode: false,
          currency: "cad",
          amount_total: d.totals.totalCents,
          metadata: { ref_type: "booking", ref_id: d.draftId, user_id: USER },
        });
        expect((await paidAtStripe(session, d.totals.totalCents)).status).toBe(200);
        const events = (
          (await wallet(
            `select envelope from wallet.outbox where envelope->'data'->>'refId' = $1 order by id`,
            [d.draftId],
          )) as { envelope: Envelope }[]
        ).map((r) => r.envelope);
        expect(events.map((e) => e.type)).toEqual(["payment.succeeded", "hold.created"]);
        const lane = await deliver("heydovo-local-order-booking-service-from-wallet", events);
        expect(lane.explicitAcks.sort()).toEqual(["m0", "m1"]);
        const holdId = (events[1]?.data as { holdId: string }).holdId;
        expect(
          await t.sql("select status, hold_id from orders.bookings where id = $1", [d.draftId]),
        ).toEqual([{ status: "BOOKED", hold_id: holdId }]);
        // booking.confirmed was written and published (its row left the outbox).
        expect(
          await t.sql("select 1 from orders.outbox where envelope->'data'->>'bookingId' = $1", [
            d.draftId,
          ]),
        ).toEqual([]);
        expect(
          await t.sql(
            "select to_status from orders.status_events where ref_type = 'booking' and ref_id = $1 order by id",
            [d.draftId],
          ),
        ).toEqual(
          ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT", "BOOKED"].map((to_status) => ({
            to_status,
          })),
        );
        expect(await agent.getStatus({ ref: d.ref, userId: USER }, meta())).toMatchObject({
          refType: "booking",
          refId: d.draftId,
          status: "BOOKED",
        });

        // Order-booking B (D-179): through this Worker's own agent door (the real clock, days
        // before the slot), setting off is refused (PR #148 review M1) and a no-show by text is
        // FORBIDDEN (review M2). Then, the clock moved, the pro sets off by WhatsApp 2 hours before
        // the slot and marks the customer a no-show in the portal 15 minutes into it, and the real
        // wallet charges the paid link's hold once: the whole total, the call-out less commission
        // to the pro.
        const pro = { ...staff(STAFF_A, "whatsapp"), vendorId: FIXIT_ID };
        const noShow = { missedBy: "customer" as const, arrivedAt: slot.startsAt };
        expect(
          (
            await refusal(
              agent.updateBookingStatus(
                { ref: d.ref, status: "ON_THE_WAY", actor: pro, idempotencyKey: key("otw") },
                meta(),
              ),
            )
          ).code,
        ).toBe("INVALID_TRANSITION");
        expect(
          (
            await refusal(
              agent.updateBookingStatus(
                { ref: d.ref, status: "NO_SHOW", noShow, actor: pro, idempotencyKey: key("ns") },
                meta(),
              ),
            )
          ).code,
        ).toBe("FORBIDDEN");
        t.advance(Date.parse(slot.startsAt) - 120 * MINUTE - t.now());
        await t.h.updateBookingStatus(
          { ref: d.ref, status: "ON_THE_WAY", actor: pro, idempotencyKey: key("otw") },
          meta(),
        );
        t.deps.clients.wallet = boundClients(env).wallet;
        t.advance(Date.parse(slot.startsAt) + 15 * MINUTE - t.now());
        await t.h.updateBookingStatus(
          {
            ref: d.ref,
            status: "NO_SHOW",
            noShow,
            actor: { ...pro, via: "portal" },
            idempotencyKey: key("no-show"),
          },
          meta(),
        );
        expect(
          await t.sql("select status, settlements from orders.bookings where id = $1", [d.draftId]),
        ).toEqual([
          {
            status: "NO_SHOW",
            settlements: expect.arrayContaining([
              expect.objectContaining({ key: `${d.draftId}:capture`, done: true }),
            ]) as unknown,
          },
        ]);
        expect(
          await wallet("select status, amount_cents from wallet.holds where id = $1", [holdId]),
        ).toEqual([{ status: "captured", amount_cents: d.totals.totalCents }]);
      } finally {
        await stripe(`/v1/checkout/sessions/${session}/expire`, "POST").catch(() => undefined);
      }
    },
  );
});

describe(`the wallet's LINK_EXPIRED on our pay page (D-152, amended)${STRIPE ? "" : " (Stripe skipped: no TEST_STRIPE_SECRET_KEY or TEST_STRIPE_KEY_FILE)"}`, () => {
  const doors = env as unknown as Record<string, unknown>;
  /** The real wallet Worker with PAY_LINK_MODE=embedded, as staging will run it after the flip. */
  const embedded = { ...env, WALLET: doors["WALLET_EMBEDDED"] } as typeof env;
  const walletClient = boundClients(embedded).wallet;
  const walletDb = (text: string, values: unknown[]) =>
    withActor(
      hyperdriveConnect(doors["WALLET_DB"] as Hyperdrive),
      SYSTEM,
      async (db) => (await db.query(text, values)).rows,
    );
  function onOurPage() {
    const t = real();
    t.control.card = undefined;
    Object.assign(t.deps.clients, { wallet: walletClient });
    return t;
  }
  /**
   * An earlier YES whose link the wallet made but whose answer never reached the order (a lost
   * write): the wallet holds the key, and auth-security's `pay_link` link was used since, so the
   * wallet can no longer mint it again under that key.
   */
  async function linkUsedUp(
    ref: { refType: "order" | "booking"; refId: string },
    d: {
      amountCents: number;
      summaryHash: string;
      slotEndsAt?: string;
    },
  ) {
    await walletClient.createPaymentLink(
      {
        userId: USER,
        ...ref,
        amountCents: d.amountCents,
        part: "order",
        summaryHash: d.summaryHash,
        ...(d.slotEndsAt === undefined ? {} : { slotEndsAt: d.slotEndsAt }),
        idempotencyKey: `${ref.refId}:order:link:${d.summaryHash}`,
      },
      meta(),
    );
    const used = await authDb(
      `update authsec.secure_links set used_at = now()
       where purpose = 'pay_link' and ref_id = $1 and used_at is null returning id`,
      [ref.refId],
    );
    expect(used).toHaveLength(1);
  }
  const cancelIntents = async (refId: string) => {
    const rows = (await walletDb(
      "select payment_intent_id from wallet.payment_links where ref_id = $1",
      [refId],
    )) as { payment_intent_id: string | null }[];
    for (const { payment_intent_id: pi } of rows) {
      if (pi !== null) {
        await fetch(`https://api.stripe.com/v1/payment_intents/${pi}/cancel`, { method: "POST" });
      }
    }
  };

  it.skipIf(!STRIPE)(
    "an order: SUMMARY_CHANGED, the summary expired, and a new summary's YES gets a fresh link on our page",
    async () => {
      const t = onOurPage();
      const d = await draft(t, { fulfilment: "pickup" });
      const again = await draft(t, { fulfilment: "pickup" });
      try {
        await linkUsedUp(
          { refType: "order", refId: d.draftId },
          { amountCents: d.totals.totalCents, summaryHash: d.summaryHash },
        );
        const yes = { draftId: d.draftId, summaryHash: d.summaryHash };
        expect(
          (await refusal(t.h.requestConfirmation({ ...yes, idempotencyKey: key("yes") }, meta())))
            .code,
        ).toBe("SUMMARY_CHANGED");
        expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "EXPIRED"]);
        // Never asked again under the dead key: the same summary is past.
        expect(
          (await refusal(t.h.requestConfirmation({ ...yes, idempotencyKey: key("yes") }, meta())))
            .code,
        ).toBe("INVALID_TRANSITION");

        // The summary shown again (a new draft of the same basket): the YES gets a live link.
        const out = (await t.h.requestConfirmation(
          { draftId: again.draftId, summaryHash: again.summaryHash, idempotencyKey: key("yes") },
          meta(),
        )) as { payLinkUrl: string };
        expect(out.payLinkUrl).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]+$/);
        expect((await t.row(again.draftId)).status).toBe("AWAITING_PAYMENT");
      } finally {
        await cancelIntents(d.draftId);
        await cancelIntents(again.draftId);
      }
    },
  );

  /**
   * D-164: a repeat of a YES on our pay page. The wallet answers its keyed link again, re-minted at
   * auth-security under its own key (a new token, the same expiry); no URL is kept here. Once the
   * link is used there, the wallet's LINK_EXPIRED makes the repeat INVALID_TRANSITION, and the
   * order or booking is not expired (unlike a first YES).
   */
  async function repeatOnOurPage(
    refId: string,
    confirm: () => Promise<{ payLinkUrl?: string; expiresAt: string }>,
    idempotencyKey: string,
    t: R,
  ) {
    const first = await confirm();
    const again = await confirm();
    const [one, two] = [must(first.payLinkUrl), must(again.payLinkUrl)];
    expect(two).not.toBe(one);
    expect(again.expiresAt).toBe(first.expiresAt);
    const links = await linksOf("pay_link", refId);
    expect(links).toHaveLength(1);
    expect(links[0]?.token_hash).toBe(await sha256(tokenOf(two)));
    const stored = JSON.stringify(
      await t.sql("select response from orders.idempotency where idempotency_key = $1", [
        idempotencyKey,
      ]),
    );
    for (const url of [one, two]) expect(stored).not.toContain(tokenOf(url));
    expect(stored).not.toContain("payLinkUrl");
    await authDb(
      `update authsec.secure_links set used_at = now()
       where purpose = 'pay_link' and ref_id = $1::uuid and used_at is null`,
      [refId],
    );
    expect((await refusal(confirm())).code).toBe("INVALID_TRANSITION");
  }

  it.skipIf(!STRIPE)(
    "D-164: an order's repeated YES re-keys its pay link (a new token, the same expiry); once used, INVALID_TRANSITION, not expired",
    async () => {
      const t = onOurPage();
      const d = await draft(t, { fulfilment: "pickup" });
      const input = { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") };
      try {
        await repeatOnOurPage(
          d.draftId,
          async () =>
            (await t.h.requestConfirmation(input, meta())) as {
              payLinkUrl?: string;
              expiresAt: string;
            },
          input.idempotencyKey,
          t,
        );
        expect(await t.statuses(d.draftId)).toEqual(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]);
      } finally {
        await cancelIntents(d.draftId);
      }
    },
  );

  it.skipIf(!STRIPE)(
    "D-164: a booking's repeated YES re-keys its pay link, the slot held once; once used, INVALID_TRANSITION, not expired",
    async () => {
      const t = onOurPage();
      const slot = await slotIn(6);
      const d = await createRpcClient(orderBookingMethods, doors["AGENT_DOOR"] as never, {
        caller: "agent-orchestrator",
        methods: ["createBookingDraft"],
      }).createBookingDraft(bookingInput(slot), meta());
      const input = { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") };
      try {
        await repeatOnOurPage(
          d.draftId,
          async () =>
            (await t.h.requestBookingConfirmation(input, meta())) as {
              payLinkUrl?: string;
              expiresAt: string;
            },
          input.idempotencyKey,
          t,
        );
        expect(
          await t.sql(
            "select to_status from orders.status_events where ref_type = 'booking' and ref_id = $1 order by id",
            [d.draftId],
          ),
        ).toEqual(
          ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"].map((to_status) => ({ to_status })),
        );
      } finally {
        await cancelIntents(d.draftId);
      }
    },
  );

  it.skipIf(!STRIPE)("a booking: SUMMARY_CHANGED and the booking's summary expired", async () => {
    const t = onOurPage();
    const slot = await slotIn(5);
    // Through the bundle's door: priced with the staging tax table, which has the call-out's rate.
    const d = await createRpcClient(orderBookingMethods, doors["AGENT_DOOR"] as never, {
      caller: "agent-orchestrator",
      methods: ["createBookingDraft"],
    }).createBookingDraft(bookingInput(slot), meta());
    try {
      await linkUsedUp(
        { refType: "booking", refId: d.draftId },
        {
          amountCents: d.totals.totalCents,
          summaryHash: d.summaryHash,
          slotEndsAt: new Date(slot.endsAt).toISOString(),
        },
      );
      expect(
        (
          await refusal(
            t.h.requestBookingConfirmation(
              { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
              meta(),
            ),
          )
        ).code,
      ).toBe("SUMMARY_CHANGED");
      expect(
        await t.sql(
          "select to_status, reason from orders.status_events where ref_type = 'booking' and ref_id = $1 order by id",
          [d.draftId],
        ),
      ).toEqual([
        { to_status: "DRAFT", reason: null },
        { to_status: "SUMMARY_SHOWN", reason: null },
        { to_status: "EXPIRED", reason: "link_expired" },
      ]);
    } finally {
      await cancelIntents(d.draftId);
    }
  });
});

describe("createBookingDraft (D-138 item 2), through this Worker's own bundle", () => {
  // seed.sql: Fix-It's one free slot, its service (call-out $99, emergency $149), and a paused trade.
  const FIXIT = "00000000-0000-7000-8000-0000000000b6";
  const SLOWFIX = "00000000-0000-7000-8000-0000000000b7";
  const LEAK = "00000000-0000-7000-8000-0000000000f6";
  const SLOW_LEAK = "00000000-0000-7000-8000-0000000000f7";
  const PAUSEDFIX = "00000000-0000-7000-8000-0000000000b8";
  const PAUSED_LEAK = "00000000-0000-7000-8000-0000000000f8";
  const doors = env as unknown as Record<string, unknown>;
  const agent = createRpcClient(orderBookingMethods, doors["AGENT_DOOR"] as never, {
    caller: "agent-orchestrator",
    methods: ["createBookingDraft"],
    sleep: () => Promise.resolve(),
  });
  const freeSlot = async () => {
    const from = new Date();
    const { slots } = await boundClients(env).vendors.getAvailability(
      {
        vendorId: FIXIT,
        range: {
          from: from.toISOString(),
          to: new Date(from.getTime() + 7 * 86_400_000).toISOString(),
        },
      },
      meta(),
    );
    return must(slots[0]);
  };
  const book = (input: {
    vendorId?: string;
    serviceId?: string;
    emergency?: boolean;
    key?: string;
    slot: { startsAt: string; endsAt: string };
    extra?: { quoteId?: string; photoKeys?: string[]; notes?: string };
  }) =>
    agent.createBookingDraft(
      {
        userId: USER,
        vendorId: input.vendorId ?? FIXIT,
        serviceId: input.serviceId ?? LEAK,
        slotStart: input.slot.startsAt,
        slotEnd: input.slot.endsAt,
        emergency: input.emergency ?? false,
        addressId: ADDRESS_ID,
        idempotencyKey: input.key ?? key("booking"),
        ...input.extra,
      },
      meta(),
    );

  it("prices the call-out fee with the staging rates at the customer's address (Ontario), and keeps it", async () => {
    const slot = await freeSlot();
    const k = key("booking");
    const d = await book({ slot, key: k });
    // Rule 9: the same key answers the same draft, and keeps one booking.
    expect(await book({ slot, key: k })).toEqual(d);
    expect((await refusal(book({ slot, key: k, emergency: true }))).code).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    expect(
      await real().sql("select 1 from orders.bookings where idempotency_key = $1", [k]),
    ).toHaveLength(1);
    expect(d).toMatchObject({
      status: "SUMMARY_SHOWN",
      vendorName: "Fix-It",
      serviceName: "Leak repair",
      slotStart: slot.startsAt,
      emergency: false,
      calloutFeeCents: 9900,
      totals: {
        itemsSubtotalCents: 9900,
        itemsTaxCents: 1287,
        feesTaxCents: 33,
        taxCents: 1320,
        deliveryFeeCents: 0,
        serviceFeeCents: 250,
        totalCents: 11470,
      },
      // The bundle's Vault stand-in says no saved card: by payment link.
      paymentPlan: { walletCents: 0, linkCents: 11470 },
    });
    expect(d.ref).toMatch(/^B[0-9]{4,6}$/);
    const t = real();
    expect(
      await t.sql(
        "select status, total_cents, commission_bps, user_id from orders.bookings where id = $1",
        [d.draftId],
      ),
    ).toEqual([
      { status: "SUMMARY_SHOWN", total_cents: 11470, commission_bps: 800, user_id: USER },
    ]);
    expect(
      (
        await t.sql(
          "select to_status from orders.status_events where ref_type = 'booking' and ref_id = $1 order by id",
          [d.draftId],
        )
      ).map((r) => (r as { to_status: string }).to_status),
    ).toEqual(["DRAFT", "SUMMARY_SHOWN"]);
  });

  it("an emergency charges the emergency call-out fee, under its own summary", async () => {
    const slot = await freeSlot();
    const d = await book({ slot, emergency: true });
    expect(d.summaryHash).not.toBe((await book({ slot })).summaryHash);
    expect(d).toMatchObject({
      calloutFeeCents: 14900,
      totals: { totalCents: 14900 + 1937 + 250 + 33 },
    });
  });

  it("refuses a slot that is not free (SLOT_TAKEN), a trade not approved and a service of another trade (VENDOR_CLOSED), what is not built (VALIDATION_FAILED)", async () => {
    const slot = await freeSlot();
    const later = {
      startsAt: new Date(Date.parse(slot.startsAt) + 3_600_000).toISOString(),
      endsAt: new Date(Date.parse(slot.endsAt) + 3_600_000).toISOString(),
    };
    expect((await refusal(book({ slot: later }))).code).toBe("SLOT_TAKEN");
    // The free slot's start, but not its end: only a whole free slot is offered.
    const shorter = {
      startsAt: slot.startsAt,
      endsAt: new Date(Date.parse(slot.endsAt) - 3_600_000).toISOString(),
    };
    expect((await refusal(book({ slot: shorter }))).code).toBe("SLOT_TAKEN");
    // catalogue answers vendorApproved: false for the paused trade's service.
    expect((await refusal(book({ vendorId: SLOWFIX, serviceId: SLOW_LEAK, slot }))).code).toBe(
      "VENDOR_CLOSED",
    );
    expect((await refusal(book({ vendorId: SLOWFIX, slot }))).code).toBe("VENDOR_CLOSED");
    // Approved in catalogue's signals, paused in vendor-service: getVendor refuses.
    expect((await refusal(book({ vendorId: PAUSEDFIX, serviceId: PAUSED_LEAK, slot }))).code).toBe(
      "VENDOR_CLOSED",
    );
    // A free slot already started (seed.sql), though getAvailability lists it.
    const now = Date.now();
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    const started = {
      startsAt: new Date(hour - 3_600_000).toISOString(),
      endsAt: new Date(hour + 3_600_000).toISOString(),
    };
    expect((await refusal(book({ slot: started }))).code).toBe("SLOT_TAKEN");
    // Not built yet, so refused rather than kept unchecked: a quote, a photo not the customer's
    // inbound one, a slot that ends before it starts.
    expect((await refusal(book({ slot, extra: { quoteId: SLOW_LEAK } }))).code).toBe(
      "VALIDATION_FAILED",
    );
    expect(
      (await refusal(book({ slot, extra: { photoKeys: ["vendor-docs/b6/licence.pdf"] } }))).code,
    ).toBe("VALIDATION_FAILED");
    expect(
      (await refusal(book({ slot: { startsAt: slot.endsAt, endsAt: slot.startsAt } }))).code,
    ).toBe("VALIDATION_FAILED");
    expect(
      await real().sql("select 1 from orders.bookings where vendor_id = any($1)", [
        [SLOWFIX, PAUSEDFIX],
      ]),
    ).toEqual([]);
  });
  it("a booking's YES holds the slot at vendor-service (a second booking of it: SLOT_TAKEN), B refs are found, and the sweep expires what is not paid", async () => {
    const t = real();
    const slot = await slotIn(3);
    interface Drafted {
      draftId: string;
      ref: string;
      summaryHash: string;
      totals: { totalCents: number };
    }
    // Ontario's 13% as staging's unconfirmed table (the logic deps' rates have no trade_service),
    // and the wallet's typed fake for the link (Stripe is the next describe's).
    (t.deps as { taxRates: unknown }).taxRates = () =>
      Promise.resolve({ items: { trade_service: 1_300 }, fees: 1_300 });
    t.control.card = undefined;
    const first = (await t.h.createBookingDraft(bookingInput(slot), meta())) as Drafted;
    const second = (await t.h.createBookingDraft(bookingInput(slot), meta())) as Drafted;
    expect(await t.h.getStatus({ ref: first.ref, userId: USER }, meta())).toMatchObject({
      refType: "booking",
      refId: first.draftId,
      status: "SUMMARY_SHOWN",
    });
    expect((await refusal(t.h.getStatus({ ref: first.ref, userId: STAFF_A }, meta()))).code).toBe(
      "NOT_FOUND",
    );
    const yes = (d: { draftId: string; summaryHash: string }) => ({
      draftId: d.draftId,
      summaryHash: d.summaryHash,
      idempotencyKey: key("yes"),
    });
    // The agent's door: only a summary its code marked shown.
    expect((await refusal(t.h.requestBookingConfirmationMarked(yes(first), meta()))).code).toBe(
      "SUMMARY_CHANGED",
    );
    await t.h.markSummaryShown({ ...yes(first), idempotencyKey: key("shown") }, meta());
    const out = (await t.h.requestBookingConfirmationMarked(yes(first), meta())) as {
      expiresAt: string;
    };
    expect(out).toMatchObject({ status: "AWAITING_PAYMENT" });
    // D-152: the link is bound to the summary the customer said YES to.
    expect(t.calls(t.fakes.wallet, "createPaymentLink")[0]).toMatchObject({
      refType: "booking",
      refId: first.draftId,
      amountCents: first.totals.totalCents,
      summaryHash: first.summaryHash,
      // D-152 amended: the booked slot's end, for the wallet's 5-day rule.
      slotEndsAt: new Date(slot.endsAt).toISOString(),
    });
    // The slot is held for the first: the second's YES is refused and changes nothing.
    expect((await refusal(t.h.requestBookingConfirmation(yes(second), meta()))).code).toBe(
      "SLOT_TAKEN",
    );
    const status = async (id: string) =>
      (await t.sql("select status from orders.bookings where id = $1", [id]))[0];
    expect(await status(second.draftId)).toEqual({ status: "SUMMARY_SHOWN" });
    // Money that is not the booking's (another amount, another person) confirms nothing (rule 8).
    const paid = { userId: USER, refId: first.draftId, amountCents: first.totals.totalCents };
    expect(await walletPaid({ ...paid, amountCents: paid.amountCents - 1 })).toEqual(["m0"]);
    expect(await walletPaid({ ...paid, userId: WA_USER })).toEqual(["m0"]);
    expect(await status(first.draftId)).toEqual({ status: "AWAITING_PAYMENT" });
    // Both end 30 minutes on (the summary's window, the link's life): live up to that moment, then
    // EXPIRED by the sweep.
    expect(Date.parse(out.expiresAt)).toBe(t.now() + 30 * MINUTE);
    t.advance(30 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(await status(second.draftId)).toEqual({ status: "SUMMARY_SHOWN" });
    expect(await status(first.draftId)).toEqual({ status: "AWAITING_PAYMENT" });
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(await status(second.draftId)).toEqual({ status: "EXPIRED" });
    expect(await status(first.draftId)).toEqual({ status: "EXPIRED" });
    // Paid too late: not brought back; given back by a refund (D-173; the real wallet holds no
    // such payment here, so it refuses it and ops are told: the event is still taken once).
    expect(await walletPaid(paid)).toEqual(["m0"]);
    expect(await status(first.draftId)).toEqual({ status: "EXPIRED" });
    expect(
      await t.sql("select settlements->0->>'key' as key from orders.bookings where id = $1", [
        first.draftId,
      ]),
    ).toEqual([{ key: `${first.draftId}:refund` }]);

    // F8: the sweep's EXPIRED freed the first's slot at the real vendor-service, naming the
    // booking, so a new booking of the same slot holds it now.
    const third = (await t.h.createBookingDraft(bookingInput(slot), meta())) as Drafted;
    await t.h.requestBookingConfirmation(yes(third), meta());
    expect(await status(third.draftId)).toEqual({ status: "AWAITING_PAYMENT" });
    // F1 / D-171 F2: the slot lost before the payment arrives (freed, then held by another
    // booking): the check before BOOKED finds it gone, so never BOOKED; cancelled, the whole
    // payment given back and the customer told.
    const vendors = boundClients(env).vendors;
    const [held] = (await t.sql("select slot_id from orders.bookings where id = $1", [
      third.draftId,
    ])) as { slot_id: string }[];
    await vendors.releaseSlot(
      { slotId: must(held).slot_id, bookingId: third.draftId, idempotencyKey: key("release") },
      meta(),
    );
    await vendors.holdSlot(
      {
        vendorId: FIXIT_ID,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        bookingId: uuidv7(),
        idempotencyKey: key("other"),
      },
      meta(),
    );
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "booking",
      refId: third.draftId,
      amountCents: third.totals.totalCents,
      method: "link",
    });
    expect(await status(third.draftId)).toEqual({ status: "CANCELLED" });
    expect(t.calls(t.fakes.wallet, "refund").filter((r) => r["refId"] === third.draftId)).toEqual([
      expect.objectContaining({
        refType: "booking",
        amountCents: third.totals.totalCents,
        reasonKind: "auto_cancelled",
      }),
    ]);
    expect(
      await t.sql(
        "select to_status, reason from orders.status_events where ref_type = 'booking' and ref_id = $1 order by id",
        [third.draftId],
      ),
    ).toEqual([
      { to_status: "DRAFT", reason: null },
      { to_status: "SUMMARY_SHOWN", reason: null },
      { to_status: "AWAITING_PAYMENT", reason: null },
      { to_status: "CANCELLED", reason: "slot_unavailable" },
    ]);
  });
});

/** vendor-service's own slots, through its own role (test only), read and written as system. */
const vendorDb = (text: string, values: unknown[]) =>
  withActor(
    hyperdriveConnect((env as unknown as Record<string, unknown>)["VENDOR_DB"] as Hyperdrive),
    SYSTEM,
    async (db) => (await db.query(text, values)).rows as Record<string, unknown>[],
    "write",
  );
/** vendor-service's SLOT_BOOK_SQL (its src/db.ts), run as its `booking.confirmed` consumer runs it. */
const VENDOR_SLOT_BOOK_SQL = `update vendors.calendar_slots set status = 'booked',
  hold_expires_at = null
  where vendor_id = $1 and starts_at = $2 and ends_at = $3 and booking_id = $4
    and status in ('held', 'booked') returning id`;
// seed.sql: Fix-It's slots 8 and 9 days ahead, for this test only.
const RELEASE_SLOT_A = "00000000-0000-7000-8000-0000000000e1";
const RELEASE_SLOT_B = "00000000-0000-7000-8000-0000000000e2";

describe("a cancel's release at the real vendor-service (PR #136 follow-up N1; review F3)", () => {
  it("the cancelled booking's booked slot is free again, after the cancel committed; another booking's booked slot is untouched", async () => {
    const t = real();
    (t.deps as { taxRates: unknown }).taxRates = () =>
      Promise.resolve({ items: { trade_service: 1_300 }, fees: 1_300 });
    t.control.card = undefined;
    interface Drafted {
      draftId: string;
      summaryHash: string;
      totals: { totalCents: number };
    }
    const slotRow = async (id: string) =>
      must(
        (
          await vendorDb(
            "select status, booking_id, starts_at, ends_at from vendors.calendar_slots where id = $1",
            [id],
          )
        )[0],
      );
    const status = async (id: string) =>
      (await t.sql("select status from orders.bookings where id = $1", [id]))[0];
    async function bookedAt(slotId: string): Promise<Drafted> {
      const row = await slotRow(slotId);
      const slot = {
        startsAt: new Date(row["starts_at"] as string).toISOString(),
        endsAt: new Date(row["ends_at"] as string).toISOString(),
      };
      const d = (await t.h.createBookingDraft(bookingInput(slot), meta())) as Drafted;
      await t.h.requestBookingConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
        meta(),
      );
      await t.deliver(walletPaymentsEvents["payment.succeeded"], {
        userId: USER,
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        method: "link",
      });
      expect(await status(d.draftId)).toEqual({ status: "BOOKED" });
      // vendor-service's `booking.confirmed` consumer books it (no queue consumer bound here).
      expect(
        await vendorDb(VENDOR_SLOT_BOOK_SQL, [FIXIT_ID, slot.startsAt, slot.endsAt, d.draftId]),
      ).toHaveLength(1);
      expect(await slotRow(slotId)).toMatchObject({ status: "booked", booking_id: d.draftId });
      return d;
    }
    const a = await bookedAt(RELEASE_SLOT_A);
    const b = await bookedAt(RELEASE_SLOT_B);
    // The release is asked only once the cancel has committed (read in a transaction of its own).
    const seen: unknown[] = [];
    const vendors = t.deps.clients.vendors as unknown as {
      releaseSlot: (...args: unknown[]) => unknown;
    };
    const inner = vendors.releaseSlot.bind(vendors);
    vendors.releaseSlot = async (...args: unknown[]) => {
      seen.push(await status(a.draftId));
      return inner(...args);
    };
    expect(
      await t.h.cancel(
        {
          refId: a.draftId,
          by: "user",
          reason: "plans changed",
          confirm: true,
          idempotencyKey: key("cancel"),
        },
        meta(),
      ),
    ).toMatchObject({ cancelled: true });
    expect(seen).toEqual([{ status: "CANCELLED" }]);
    expect(await status(a.draftId)).toEqual({ status: "CANCELLED" });
    expect(await slotRow(RELEASE_SLOT_A)).toMatchObject({ status: "free", booking_id: null });
    expect(await slotRow(RELEASE_SLOT_B)).toMatchObject({
      status: "booked",
      booking_id: b.draftId,
    });
  });
});

describe("the secure pages' status (D-142 item 1), through this Worker's own SecurePagesApi", () => {
  const doors = env as unknown as Record<string, unknown>;
  const pages = createRpcClient(orderBookingMethods, doors["SECURE_DOOR"] as never, {
    caller: "api-gateway",
    methods: ["getStatus"],
    sleep: () => Promise.resolve(),
  });
  const agent = createRpcClient(orderBookingMethods, doors["AGENT_DOOR"] as never, {
    caller: "agent-orchestrator",
    methods: ["createDraft", "createBookingDraft"],
    sleep: () => Promise.resolve(),
  });

  it("answers the link's own order or booking to the link's person only, never by a typed ref", async () => {
    const order = await agent.createDraft(
      {
        userId: USER,
        vendorId: VENDOR,
        items: [{ productId: PALM, qty: 1 }],
        fulfilment: "pickup",
        idempotencyKey: key("draft"),
      },
      meta(),
    );
    const booking = await agent.createBookingDraft(bookingInput(await slotIn(2)), meta());
    for (const [refType, d] of [
      ["order", order],
      ["booking", booking],
    ] as const) {
      expect(await pages.getStatus({ refId: d.draftId, userId: USER }, meta())).toMatchObject({
        refType,
        refId: d.draftId,
        ref: d.ref,
        status: "SUMMARY_SHOWN",
        totals: d.totals,
      });
      // Another person's link, no person, or a typed ref in place of the link's id: nothing.
      for (const input of [
        { refId: d.draftId, userId: WA_USER },
        { refId: d.draftId },
        { ref: d.ref, userId: USER },
      ]) {
        expect((await refusal(pages.getStatus(input, meta()))).code).toBe("NOT_FOUND");
      }
    }
  });
});

describe("getTrackLink (D-153), through this Worker's AgentApi and the real auth-security Worker", () => {
  const doors = env as unknown as Record<string, unknown>;
  const agent = createRpcClient(orderBookingMethods, doors["AGENT_DOOR"] as never, {
    caller: "agent-orchestrator",
    methods: ["createDraft", "createBookingDraft", "getTrackLink"],
    sleep: () => Promise.resolve(),
  });
  const pickup = () =>
    agent.createDraft(
      {
        userId: USER,
        vendorId: VENDOR,
        items: [{ productId: PALM, qty: 1 }],
        fulfilment: "pickup",
        idempotencyKey: key("draft"),
      },
      meta(),
    );

  it("the customer's delivery order: a 7-day `track` link, a retry the same link; else NOT_FOUND", async () => {
    const t = real();
    // A delivery order without Uber's sandbox: a pickup draft made a delivery in the database.
    const order = await pickup();
    const row = await t.row(order.draftId);
    await t.deps.store.tx(
      SYSTEM,
      (tx) => tx.saveOrder({ ...row, fulfilment: "delivery" }),
      "write",
    );
    expect((await t.row(order.draftId)).fulfilment).toBe("delivery");
    const input = { refId: order.draftId, userId: USER, idempotencyKey: key("track") };
    const before = Date.now();
    const link = await agent.getTrackLink(input, meta());
    // auth-security's own link (SECURE_LINK_BASE_URL + a 43-character token), 7 days (§8).
    expect(link.url).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    const days = (Date.parse(link.expiresAt) - before) / (24 * 60 * MINUTE);
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
    // The same key: the same link (auth-security gives it a new token), never a second one.
    const again = await agent.getTrackLink(input, meta());
    expect(again.expiresAt).toBe(link.expiresAt);
    // Kept nowhere here: not in the order, its events or its keyed answers.
    const stored = JSON.stringify([
      await t.row(order.draftId),
      await t.outbox(order.draftId),
      await t.sql("select response from orders.idempotency", []),
    ]);
    for (const url of [link.url, again.url]) expect(stored).not.toContain(url.slice(-43));

    // Another person's order, a pickup order, a booking, an unknown id: NOT_FOUND.
    const pickupOrder = await pickup();
    const booking = await agent.createBookingDraft(bookingInput(await slotIn(2)), meta());
    for (const refused of [
      { refId: order.draftId, userId: WA_USER },
      { refId: pickupOrder.draftId, userId: USER },
      { refId: booking.draftId, userId: USER },
      { refId: uuidv7(), userId: USER },
    ]) {
      const code = (
        await refusal(agent.getTrackLink({ ...refused, idempotencyKey: key("track") }, meta()))
      ).code;
      expect(code).toBe("NOT_FOUND");
    }
  });

  it("a paid booking (D-187): a `track` link bound to it, which the secure pages' getStatus answers with its booking view", async () => {
    const t = real();
    const d = await agent.createBookingDraft(bookingInput(await slotIn(2)), meta());
    // Paid: BOOKED in the database (the payment flows themselves are tested above).
    const row = must(await t.deps.store.tx(SYSTEM, (tx) => tx.booking(d.draftId)));
    await t.deps.store.tx(SYSTEM, (tx) => tx.saveBooking({ ...row, status: "BOOKED" }), "write");
    const input = { refId: d.draftId, userId: USER, idempotencyKey: key("track") };
    const link = await agent.getTrackLink(input, meta());
    expect(link.url).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    const rows = await authDb(
      `select user_id, ref_type, token_hash from authsec.secure_links
       where purpose = 'track' and ref_id = $1::uuid`,
      [d.draftId],
    );
    expect(rows).toEqual([
      { user_id: USER, ref_type: "booking", token_hash: await sha256(tokenOf(link.url)) },
    ]);
    // Kept nowhere here: not in the booking or its keyed answers.
    const stored = JSON.stringify([
      await t.sql("select * from orders.bookings where id = $1", [d.draftId]),
      await t.sql("select response from orders.idempotency", []),
    ]);
    expect(stored).not.toContain(tokenOf(link.url));
    // What the gateway then reads for that link (its refId and userId), through SecurePagesApi.
    const pages = createRpcClient(orderBookingMethods, doors["SECURE_DOOR"] as never, {
      caller: "api-gateway",
      methods: ["getStatus"],
      sleep: () => Promise.resolve(),
    });
    expect(await pages.getStatus({ refId: d.draftId, userId: USER }, meta())).toMatchObject({
      refType: "booking",
      status: "BOOKED",
      booking: {
        serviceName: expect.any(String) as unknown,
        slotStart: row.slotStart.toISOString(),
        slotEnd: row.slotEnd.toISOString(),
        emergency: false,
        calloutFeeCents: row.calloutFeeCents,
      },
    });
  });
});

describe("D-136: a delivery the courier could not reach is refused before the summary", () => {
  const delivery = (
    t: R,
    input: { userId: string; vendorId: string; productId: string; addressId: string },
  ) =>
    refusal(
      t.h.createDraft(
        {
          userId: input.userId,
          vendorId: input.vendorId,
          items: [{ productId: input.productId, qty: 1 }],
          fulfilment: "delivery",
          addressId: input.addressId,
          deliveryQuoteId: "00000000-0000-7000-8000-0000000000f1",
          idempotencyKey: key("draft"),
        },
        meta(),
      ),
    );
  const ordersOf = (t: R, userId: string) =>
    t.sql("select id from orders.orders where user_id = $1", [userId]);

  it("a store with no public phone: NOT_SERVED (Dovo offers pickup), and its pickup draft is priced", async () => {
    const t = real();
    expect(
      (
        await delivery(t, {
          userId: USER,
          vendorId: QUIET,
          productId: QUIET_OIL,
          addressId: ADDRESS_ID,
        })
      ).code,
    ).toBe("NOT_SERVED");
    const pickup = (await t.h.createDraft(
      {
        userId: USER,
        vendorId: QUIET,
        items: [{ productId: QUIET_OIL, qty: 1 }],
        fulfilment: "pickup",
        idempotencyKey: key("draft"),
      },
      meta(),
    )) as DraftOut;
    expect(pickup).toMatchObject({ status: "SUMMARY_SHOWN", totals: { itemsSubtotalCents: 899 } });
  });

  it("a customer with no phone (WhatsApp only): PHONE_REQUIRED, nothing written", async () => {
    const t = real();
    expect(
      (
        await delivery(t, {
          userId: WA_USER,
          vendorId: VENDOR,
          productId: PALM,
          addressId: WA_ADDRESS,
        })
      ).code,
    ).toBe("PHONE_REQUIRED");
    expect(await ordersOf(t, WA_USER)).toEqual([]);
  });
});

describe("nobody accepts in time (§5)", () => {
  it("a reply after the accept timeout auto-cancels, says so, and releases everything", async () => {
    const t = real();
    const d = await confirmed(t, { fulfilment: "pickup" });
    t.advance(11 * MINUTE);
    const late = await refusal(
      t.h.accept({ ref: d.ref, actor: staff(STAFF_A, "sms"), idempotencyKey: key() }, meta()),
    );
    expect(late.code).toBe("INVALID_TRANSITION");
    expect(late.details).toMatchObject({ current: "AUTO_CANCELLED" });
    const row = await t.row(d.draftId);
    expect(row.status).toBe("AUTO_CANCELLED");
    expect(allDone(row)).toBe(true);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ holdId: row.holdId, amountCents: d.totals.totalCents }),
    ]);
    const [cancelled] = await t.outbox(d.draftId, "order.cancelled");
    expect(cancelled?.data).toMatchObject({ by: "system", refundCents: d.totals.totalCents });
  });

  it("the sweep auto-cancels the order nobody accepted, and expires a summary after 30 minutes (not at 29)", async () => {
    const t = real();
    const d = await confirmed(t, { fulfilment: "pickup" });
    const shown = await draft(t, { fulfilment: "pickup" });
    t.advance(11 * MINUTE);
    await t.h.runDue(SWEEP);
    const cancelled = await t.row(d.draftId);
    expect(cancelled.status).toBe("AUTO_CANCELLED");
    expect(allDone(cancelled)).toBe(true);
    expect((await t.row(shown.draftId)).status).toBe("SUMMARY_SHOWN");
    t.advance(18 * MINUTE);
    await t.h.runDue(SWEEP);
    expect((await t.row(shown.draftId)).status).toBe("SUMMARY_SHOWN");
    t.advance(2 * MINUTE);
    await t.h.runDue(SWEEP);
    expect((await t.row(shown.draftId)).status).toBe("EXPIRED");
  });
});

describe("D-141: staging's sample shops accept and get ready on their own, after the payment", () => {
  it("a listed shop's paid order is accepted by the sweep and ready two minutes on, each once; an unlisted shop's waits", async () => {
    const t = real();
    t.deps.autoAcceptVendorIds = [VENDOR];
    const d = await confirmed(t, { fulfilment: "pickup" });
    // Not before the payment (rule 8): a draft awaiting its YES is left alone.
    const unpaid = await draft(t, { fulfilment: "pickup" });
    await t.h.runDue(SWEEP);
    expect((await t.row(d.draftId)).status).toBe("PREPARING");
    expect((await t.row(unpaid.draftId)).status).toBe("SUMMARY_SHOWN");
    t.advance(AUTO_READY_AFTER_MS - 1);
    await t.h.runDue(SWEEP);
    expect((await t.row(d.draftId)).status).toBe("PREPARING");
    t.advance(1);
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect((await t.row(d.draftId)).status).toBe("READY_FOR_PICKUP");
    // The vendor's own path: its events once each, the pickup code in order.ready.
    expect(await t.outbox(d.draftId, "order.accepted")).toHaveLength(1);
    const ready = await t.outbox(d.draftId, "order.ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]?.data).toHaveProperty("pickupCode");
    expect(await t.statuses(d.draftId)).toEqual(
      expect.arrayContaining(["CONFIRMED", "ACCEPTED", "PREPARING", "READY_FOR_PICKUP"]),
    );

    const other = real();
    other.deps.autoAcceptVendorIds = ["00000000-0000-7000-8000-5eed000000a1"];
    const waits = await confirmed(other, { fulfilment: "pickup" });
    await other.h.runDue(SWEEP);
    expect((await other.row(waits.draftId)).status).toBe("CONFIRMED");
  });
});

describe("a changed draft (§4)", () => {
  it("re-priced with fewer items: a new summary, the dropped line kept as removed", async () => {
    const t = real();
    const d = await draft(t, { fulfilment: "pickup" });
    const next = (await t.h.updateDraft(
      { draftId: d.draftId, items: [{ productId: PALM, qty: 1 }], idempotencyKey: key("u") },
      meta(),
    )) as DraftOut;
    expect(next).toMatchObject({ draftId: d.draftId, totals: { itemsSubtotalCents: 899 } });
    expect(next.summaryHash).not.toBe(d.summaryHash);
    expect((await t.row(d.draftId)).lines).toHaveLength(1);
    const lines = await t.sql(
      "select status from orders.order_items where order_id = $1 order by position",
      [d.draftId],
    );
    expect(lines).toEqual([{ status: "ok" }, { status: "removed" }]);
    const old = await refusal(
      t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
        meta(),
      ),
    );
    expect(old.code).toBe("SUMMARY_CHANGED");
    expect(
      await t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: next.summaryHash, idempotencyKey: key("c") },
        meta(),
      ),
    ).toMatchObject({ status: "AWAITING_PAYMENT", paymentPlan: { walletCents: 899 + 280 } });
  });
});

describe("cancellations (§12)", () => {
  const cancel = (t: R, refId: string, by: string, confirm: boolean) =>
    t.h.cancel(
      { refId, by, reason: "changed my mind", confirm, idempotencyKey: key() },
      meta(),
    ) as Promise<{ cancelled: boolean; refundCents: number; keptCents: number }>;

  it("the customer, before the vendor accepts: the whole hold released", async () => {
    const t = real();
    const d = await confirmed(t, { fulfilment: "pickup" });
    const total = d.totals.totalCents;
    expect(await cancel(t, d.draftId, "user", false)).toEqual({
      cancelled: false,
      refundCents: total,
      keptCents: 0,
    });
    expect((await t.row(d.draftId)).status).toBe("CONFIRMED");
    expect(await cancel(t, d.draftId, "user", true)).toMatchObject({
      cancelled: true,
      refundCents: total,
    });
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(allDone(row)).toBe(true);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ holdId: row.holdId, amountCents: total }),
    ]);
    const [event] = await t.outbox(d.draftId, "order.cancelled");
    expect(event?.data).toMatchObject({ by: "user", refundCents: total });
  });

  it("staff, after the vendor accepted: the rest released, the prepared part charged", async () => {
    const t = real();
    const d = await preparing(t, { fulfilment: "pickup" });
    const out = await cancel(t, d.draftId, "staff", true);
    expect(out.cancelled).toBe(true);
    expect(out.keptCents).toBeGreaterThan(0);
    expect(out.refundCents + out.keptCents).toBe(d.totals.totalCents);
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(allDone(row)).toBe(true);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ holdId: row.holdId, amountCents: out.refundCents }),
    ]);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([
      expect.objectContaining({ holdId: row.holdId }),
    ]);
    const [event] = await t.outbox(d.draftId, "order.cancelled");
    expect(event?.data).toMatchObject({ by: "staff", refundCents: out.refundCents });
  });
});

// Skipped unless the Uber Direct Test app's keys are given (vitest.bindings.config.ts checks the
// customer id is the Test app's before any request): the real delivery-service then has no provider.
describe.skipIf(!SANDBOX)(
  "delivery, quoted and booked by Uber Direct's Test app (real delivery Worker)",
  () => {
    it("summary marked shown, the first name asked before payment, a Test-app courier booked at ready with its details, then cancelled", async () => {
      const t = real();
      // The drop-off (Nathan Phillips Square), the customer (no first name yet) and the store's
      // public phone are seed.sql's, read through the real user-service and vendor-service Workers.
      const d = await draft(t, { fulfilment: "delivery" });
      expect(d.totals.deliveryFeeCents).toBeGreaterThan(0);
      await t.h.markSummaryShown(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("shown") },
        meta(),
      );
      const confirm = () =>
        t.h.requestConfirmation(
          { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
          meta(),
        );
      // D-129: no first name, no payment step; once saved, the same summary goes on.
      expect((await refusal(confirm())).code).toBe("FIRST_NAME_REQUIRED");
      // Saved as the agent does, through user-service's AgentApi (test-only binding).
      await createRpcClient(
        userServiceMethods,
        (env as unknown as Record<string, unknown>)["USER_AGENT"] as never,
        {
          caller: "agent-orchestrator",
          methods: USER_AGENT_ENTRYPOINT.methods,
        },
      ).updateProfile({ userId: USER, firstName: "Ada", idempotencyKey: key("name") }, meta());
      expect(await confirm()).toMatchObject({ status: "AWAITING_PAYMENT" });
      await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
      await accept(t, d.ref);
      await t.h.markReady(
        { ref: d.ref, actor: staff(STAFF_A, "link"), idempotencyKey: key("ready") },
        meta(),
      );
      // Booked at Uber's Test app through the real delivery Worker, with the courier's details.
      const booked = await t.row(d.draftId);
      expect(booked).toMatchObject({ status: "READY", courierPending: false });
      const deliveryId = must(booked.deliveryId);
      expect(booked.deliveryBookedFeeCents).toBeGreaterThan(0);
      const delivery = createRpcClient(deliveryServiceMethods, env.DELIVERY as never, {
        caller: "order-booking-service",
        methods: ["get"],
      });
      expect(await delivery.get({ deliveryId }, meta())).toMatchObject({
        orderId: d.draftId,
        provider: "uber_direct",
      });
      // Every Test-app delivery is cancelled: staff cancel the order, which cancels the courier.
      await t.h.cancel(
        {
          refId: d.draftId,
          by: "staff",
          reason: "test done",
          confirm: true,
          idempotencyKey: key(),
        },
        meta(),
      );
      const cancelled = await t.row(d.draftId);
      expect(cancelled.status).toBe("CANCELLED");
      expect(cancelled.settlements).toContainEqual(
        expect.objectContaining({ kind: "cancel_delivery", deliveryId, done: true }),
      );
      expect(await delivery.get({ deliveryId }, meta())).toMatchObject({ status: "cancelled" });
    });
  },
);
