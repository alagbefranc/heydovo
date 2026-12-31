import {
  agentOrchestratorEvents,
  authSecurityEvents,
  deliveryServiceEvents,
  messagingGatewayEvents,
  orderBookingEvents,
  render,
  TEMPLATES,
  userServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { buildEnvelope, writeEvent } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it, vi } from "vitest";

import type { ConversationDO } from "../../src/conversation";
import { hyperdriveConnect, insertRoute, postgresDb, touchConversation } from "../../src/db";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { RESET_CAP_CENTS, untilLabel } from "../../src/notices";
import { READING_MS } from "../../src/offers";
import { runRetention } from "../../src/privacy";
import { outbox, publish } from "../../src/publisher";
import { servicesFrom } from "../../src/services";
import { newState, RETAIN_MS } from "../../src/state";
import type { ConversationState } from "../../src/state";
import { cancelConfirmed, runTool } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import type { UserProfile } from "../../src/types";
import { silentLog, withSummary } from "../helpers";
import type { Integration } from "./global-setup";

/**
 * This Worker's real bindings (no fakes, D-126): catalogue-quotes, vendor-service and
 * order-booking as their real Workers, and its own `agent` schema as `svc_agent_app` under RLS
 * (test/integration/global-setup.ts). No model is called here.
 *
 * Stand-in, named: user-service's entrypoint for this Worker is not merged yet, so the cancel
 * test gives the tool the seeded user's profile directly (what getByPhone would answer).
 */

const setup: Integration = inject("integration");
const skip = setup.skip;
/** Downtown Winnipeg, about 1 km from the seeded store. */
const HOME = { lat: 49.8951, lng: -97.1384 };

const db = () => postgresDb(hyperdriveConnect(env.HYPERDRIVE));
const rows = async (sql: string, params: unknown[] = []) =>
  db().transaction(async (tx) => tx.query(sql, params));

async function help(phone: string) {
  const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
  const out = await stub.receive({
    phoneE164: phone,
    correlationId: uuidv7(),
    inbound: {
      providerMessageId: `msg-${uuidv7()}`,
      type: "text",
      textRedacted: "HELP",
      redactions: [],
    },
  });
  expect(out.path).toBe("help");
  return stub;
}

/** The inbox, and the private lanes only auth-security and the wallet send to (D-058). */
const INBOX = "heydovo-local-agent-orchestrator";
const FROM_AUTH = "heydovo-local-agent-orchestrator-from-auth-security";
const FROM_WALLET = "heydovo-local-agent-orchestrator-from-wallet";

async function deliver(body: unknown, queue = INBOX, attempts = 1): Promise<string[]> {
  const outcomes: string[] = [];
  await worker.queue(
    {
      queue,
      messages: [
        {
          id: uuidv7(),
          timestamp: new Date(),
          body: JSON.parse(JSON.stringify(body)) as unknown,
          attempts,
          ack: () => outcomes.push("ack"),
          retry: (options?: { delaySeconds?: number }) =>
            outcomes.push(
              options?.delaySeconds === undefined
                ? "retry"
                : `retry ${String(options.delaySeconds)}s`,
            ),
        },
      ],
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as never,
    env,
  );
  return outcomes;
}

describe.skipIf(skip !== undefined)(`real bindings and database (${skip ?? "real"})`, () => {
  if (setup.skip !== undefined) return;
  const { seed } = setup;

  it("search: catalogue-quotes' real answer over CATALOGUE (vendor-service behind it)", async () => {
    const out = await servicesFrom(env).catalogue?.searchProducts(
      { query: "garri", userPoint: HOME, fulfilment: "delivery", limit: 8 },
      { correlationId: uuidv7() },
    );
    expect(out?.items.map((i) => i.productId)).toEqual([seed.productId]);
    expect(out?.items[0]).toMatchObject({ vendorName: "Real Store", priceCents: 1299 });
  });

  it("a turn is logged in agent.* (no text), and an order event finds its conversation by agent.routes", async () => {
    const phone = "+16135550161";
    const stub = await help(phone);
    const doKey = stub.id.toString();
    const [conversation] = await rows(
      "select id, user_id from agent.conversations where do_key = $1",
      [doKey],
    );
    expect(conversation?.["user_id"]).toBeNull();
    const logs = await rows(
      "select path, model_calls from agent.agent_logs where conversation_id = $1",
      [conversation?.["id"]],
    );
    expect(logs).toEqual([{ path: "help", model_calls: 0 }]);

    await db().transaction((tx) =>
      insertRoute(tx, {
        refId: seed.orderId,
        refType: "order",
        ref: seed.orderRef,
        conversationId: String(conversation?.["id"]),
        at: new Date(),
      }),
    );
    const event = buildEnvelope(
      orderBookingEvents["order.accepted"],
      {
        data: { orderId: seed.orderId, ref: seed.orderRef, vendorId: seed.vendorId },
        actor: { kind: "vendor", id: uuidv7() },
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
      } as never,
      () => Date.now(),
    );
    const owner = (userId: string) =>
      db().transaction((tx) =>
        touchConversation(tx, {
          id: String(conversation?.["id"]),
          doKey,
          userId,
          at: new Date(),
        }),
      );
    const seen = async () =>
      runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
        const s = await ctx.storage.get<{ recent: string[]; seq: number }>("state");
        return { marked: s?.recent.filter((r) => r === `ev:${event.id}`).length, seq: s?.seq };
      });
    // The conversation's person is not the order's (D-135 item 3): order-booking answers NOT_FOUND
    // to getStatus with their id, and nothing is sent.
    await owner(uuidv7());
    expect(await deliver(event)).toEqual(["ack"]);
    expect((await seen()).marked).toBe(0);
    await owner(seed.userId);
    expect(await deliver(event)).toEqual(["ack"]);
    // Sent once (order-booking's real getStatus gave the store and the arrival time); a
    // redelivery is a duplicate. (The model's history only keeps messages after a customer's own,
    // so this HELP-only conversation shows the mark, not the history.)
    const first = await seen();
    expect(first.marked).toBe(1);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(await seen()).toEqual(first);
  });

  /** A conversation for `phone`, owned by `userId`, with `refId`'s route; and its sends captured. */
  async function routed(phone: string, userId: string, refId: string, ref: string) {
    const stub = await help(phone);
    const doKey = stub.id.toString();
    const [row] = await rows("select id from agent.conversations where do_key = $1", [doKey]);
    const conversationId = String(row?.["id"]);
    await db().transaction(async (tx) => {
      await touchConversation(tx, { id: conversationId, doKey, userId, at: new Date() });
      await tx.query("delete from agent.routes where ref_id = $1", [refId]);
      await insertRoute(tx, { refId, refType: "order", ref, conversationId, at: new Date() });
    });
    // The gateway's inbox: nothing consumes it in these tests, so its sends are read here.
    const sent: { idempotencyKey: string; text: string }[] = [];
    const failed: { idempotencyKey: string; text: string }[] = [];
    let failNext = false;
    await runInDurableObject(stub, (instance: ConversationDO) => {
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        TO_MESSAGING_GATEWAY: {
          send: (m: { idempotencyKey: string; data: { text: string } }) => {
            if (failNext) {
              failNext = false;
              failed.push({ idempotencyKey: m.idempotencyKey, text: m.data.text });
              return Promise.reject(new Error("queue down"));
            }
            sent.push({ idempotencyKey: m.idempotencyKey, text: m.data.text });
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    const stored = (prefix = "track:") =>
      runInDurableObject(stub, async (_i: ConversationDO, ctx) => [
        ...(await ctx.storage.list<string>({ prefix })).entries(),
      ]);
    /** Everything the Durable Object stores, as one string (to show a URL is kept nowhere). */
    const everything = () =>
      runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
        JSON.stringify([...(await ctx.storage.list()).entries()]),
      );
    return { stub, sent, failed, stored, everything, failSend: () => (failNext = true) };
  }

  const pickedUp = (orderId: string) =>
    buildEnvelope(
      deliveryServiceEvents["delivery.picked_up"],
      {
        data: {
          deliveryId: uuidv7(),
          orderId,
          provider: "uber_direct",
          etaAt: new Date(Date.now() + 25 * 60_000).toISOString(),
          trackingUrl: "https://direct-order.uber.com/raw-courier-link",
        },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
      } as never,
      () => Date.now(),
    );

  it("D-153: delivery.picked_up texts our track link (order-booking's real getTrackLink), never the courier's; a retry after a failed send texts the same link", async () => {
    const c = await routed("+16135550161", seed.userId, seed.orderId, seed.orderRef);
    const event = pickedUp(seed.orderId);
    // The link is made, then the send fails: retried, and the link is kept for the retry.
    c.failSend();
    expect(await deliver(event)).toEqual(["retry 10s"]);
    expect(c.sent).toEqual([]);
    const kept = await c.stored();
    expect(kept.map(([key]) => key)).toEqual([`track:${event.id}`]);
    const url = (kept[0]?.[1] as unknown as { url?: string } | undefined)?.url ?? "none";
    expect(url).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    // The retry texts that same link (no second getTrackLink, which would kill it), once.
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    const text = c.sent[0]?.text ?? "";
    expect(text.endsWith(`Track it here: ${url}`)).toBe(true);
    expect(text).not.toContain("uber");
    expect(c.sent[0]?.idempotencyKey).toBe(`ao-ev-${event.id}:out0`);
    expect(await c.stored()).toEqual([]);
    // A redelivery is a duplicate: no text, no new link.
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    // Still one after its mark has left the rolling `recent` (50 later messages): getTrackLink is
    // not called again, which would kill the link the customer holds.
    await runInDurableObject(c.stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<{ recent: string[] }>("state");
      if (s === undefined) throw new Error("no state");
      s.recent = s.recent.filter((r) => r !== `ev:${event.id}`);
      await ctx.storage.put("state", s);
    });
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    expect(await c.stored()).toEqual([]);
  });

  it("D-153: when getTrackLink refuses (not a delivery order), nothing is texted, never the raw courier link", async () => {
    // B4824 is the shopper's unpaid booking: getStatus finds it for them, getTrackLink answers
    // NOT_FOUND (a paid booking gets a track link since D-187).
    const c = await routed("+16135550178", seed.shopperId, seed.unpaidBookingId, "B4824");
    expect(await deliver(pickedUp(seed.unpaidBookingId))).toEqual(["ack"]);
    expect(c.sent).toEqual([]);
    expect(await c.stored()).toEqual([]);
  });

  it("D-250: order.ready texts a pickup's code with the store's real address, unit line included, once; the code is kept nowhere, on the last try either", async () => {
    const code = "K7Q2M9";
    const logs = vi.spyOn(console, "log");
    const c = await routed(SHOPPER, seed.shopperId, seed.pickupOrderId, "P4831");
    const ready = (readyAt: number) =>
      buildEnvelope(
        orderBookingEvents["order.ready"],
        {
          data: {
            orderId: seed.pickupOrderId,
            ref: "P4831",
            readyAt: new Date(readyAt).toISOString(),
            fulfilment: "pickup",
            pickupCode: code,
          },
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: `it-${uuidv7()}`,
        } as never,
        () => Date.now(),
      );
    // The location its summary was made for, as create_order_draft keeps it (src/tools.ts).
    await runInDurableObject(c.stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<ConversationState>("state");
      if (s === undefined) throw new Error("no state");
      s.refs = [
        {
          refId: seed.pickupOrderId,
          refType: "order",
          ref: "P4831",
          locationId: seed.closingLocationId,
        },
      ];
      await ctx.storage.put("state", s);
    });
    const event = ready(Date.now());
    // A send that fails on the last try: dropped, never kept by our dead-letter queue.
    c.failSend();
    expect(await deliver(event, INBOX, 5)).toEqual(["ack"]);
    expect(c.sent).toEqual([]);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.text).toContain(
      `Order P4831 is ready at Corner Store, 9 Main St, Unit 4, Winnipeg. Show this code at the counter: ${code}. Please pick it up by `,
    );
    // Past the 2-hour hold: nothing.
    expect(await deliver(ready(Date.now() - 2 * 3_600_000))).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    expect(await c.everything()).not.toContain(code);
    expect(logs.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(code);
    logs.mockRestore();
  });

  it("D-250: delivery.no_courier is offered once for the real READY order, and asked about again only while it still is; an opt-out closes it and asks nobody; the real order-booking has no such offer yet, so an answer only closes it", async () => {
    const c = await routed(SHOPPER, seed.shopperId, seed.noCourierOrderId, "D4832");
    // The real order-booking, its answers to our calls read here, and no model. The object is the
    // shopper's in the tests below too, so its own bindings are put back at the end.
    const answers: string[] = [];
    type Call = (input: unknown, meta: unknown) => Promise<unknown>;
    const real = env.ORDER_BOOKING as unknown as { chooseOverCapOption: Call; getStatus: Call };
    const bind = (orders: unknown, relay: unknown) =>
      runInDurableObject(c.stub, (instance: ConversationDO) => {
        const self = instance as unknown as { env: Env };
        self.env = {
          ...self.env,
          ORDER_BOOKING: orders,
          MESSAGING_GATEWAY: relay,
        } as unknown as Env;
      });
    const standIn = {
      getStatus: async (input: unknown, meta: unknown) => {
        const out = (await real.getStatus(input, meta)) as { status: string };
        answers.push(`status: ${out.status}`);
        return out;
      },
      chooseOverCapOption: async (input: { choice: string }, meta: unknown) => {
        try {
          const out = await real.chooseOverCapOption(input, meta);
          answers.push(`${input.choice}: ok`);
          return out;
        } catch (error) {
          answers.push(`${input.choice}: ${String((error as { code?: unknown }).code)}`);
          throw error;
        }
      },
    };
    await bind(standIn, { relayModel: () => Promise.reject(new Error("no model here")) });
    const say = (text: string) =>
      c.stub.receive({
        phoneE164: SHOPPER,
        correlationId: uuidv7(),
        inbound: {
          providerMessageId: `msg-${uuidv7()}`,
          type: "text",
          textRedacted: text,
          redactions: [],
          at: Date.now() + READING_MS,
        },
      });
    const envelope = (event: unknown, data: Record<string, unknown>) =>
      buildEnvelope(
        event as never,
        {
          data,
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: `it-${uuidv7()}`,
        } as never,
        () => Date.now(),
      );
    const offer = envelope(orderBookingEvents["delivery.no_courier"], {
      orderId: seed.noCourierOrderId,
      ref: "D4832",
      userId: seed.shopperId,
      pickupRefundCents: 499,
      cancelRefundCents: 2048,
      replyBy: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    });
    try {
      expect(await deliver(offer)).toEqual(["ack"]);
      expect(await deliver(offer)).toEqual(["ack"]);
      expect(c.sent).toHaveLength(1);
      expect(c.sent[0]?.text).toContain(
        "Order D4832 from Corner Store is ready, but we can't find a driver. You can pick it up at the store and get $4.99 back for the delivery, or we can cancel it and refund you in full, $20.48.",
      );
      const offers = () =>
        runInDurableObject(
          c.stub,
          async (_i: ConversationDO, ctx) =>
            (await ctx.storage.get<ConversationState>("state"))?.offers ?? [],
        );
      expect((await offers()).map((o) => o.ref)).toEqual(["D4832"]);
      expect((await say("hmm can I still cancel?")).path).toBe("offer_asked_again");
      expect(answers).toEqual(["status: READY"]);
      expect(c.sent).toHaveLength(2);
      const open = await offers();

      const optedOut = envelope(messagingGatewayEvents["messaging.opted_out"], {
        phoneE164: SHOPPER,
        keyword: "CANCEL",
      });
      expect(await deliver(optedOut)).toEqual(["ack"]);
      expect(await deliver(optedOut)).toEqual(["ack"]);
      expect(await offers()).toEqual([]);
      expect(answers).toHaveLength(1);
      expect(c.sent).toHaveLength(2);

      // Open again, for the answer itself.
      await runInDurableObject(c.stub, async (_i: ConversationDO, ctx) => {
        const s = await ctx.storage.get<ConversationState>("state");
        if (s === undefined) throw new Error("no state");
        await ctx.storage.put("state", { ...s, offers: open });
      });
      expect((await say("cancel it please")).path).toBe("model_failed");
      expect(answers).toEqual(["status: READY", "cancel: INVALID_TRANSITION"]);
      expect(await offers()).toEqual([]);
    } finally {
      await bind(env.ORDER_BOOKING, env.MESSAGING_GATEWAY);
    }
  });

  /** An order-booking booking event, as its outbox writes it. */
  const bookingEvent = (type: string, data: Record<string, unknown>) =>
    buildEnvelope(
      orderBookingEvents[type as "booking.on_the_way"] as never,
      {
        data,
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
      } as never,
      () => Date.now(),
    ) as { id: string; type: string };

  /** Drops an event's mark from the rolling `recent`, as 50 later messages would. */
  const forget = (stub: DurableObjectStub<ConversationDO>, eventId: string) =>
    runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<{ recent: string[] }>("state");
      if (s === undefined) throw new Error("no state");
      s.recent = s.recent.filter((r) => r !== `ev:${eventId}`);
      await ctx.storage.put("state", s);
    });

  it("D-188: booking.on_the_way texts our track link from order-booking's real getTrackLink, once, past `recent` too", async () => {
    const c = await routed(SHOPPER, seed.shopperId, seed.onTheWayBookingId, "B4828");
    const event = bookingEvent("booking.on_the_way", {
      bookingId: seed.onTheWayBookingId,
      ref: "B4828",
      etaAt: new Date(Date.now() + 25 * 60_000).toISOString(),
    });
    // The link is made, then the send fails: retried, and the link is kept for the retry.
    c.failSend();
    expect(await deliver(event)).toEqual(["retry 10s"]);
    const kept = (await c.stored()) as unknown as [string, { url: string }][];
    expect(kept.map(([key]) => key)).toEqual([`track:${event.id}`]);
    const url = kept[0]?.[1].url ?? "none";
    expect(url).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.text).toBe(
      `Fix-It is on the way for booking B4828 and should arrive in about 25 min. Follow along here: ${url}`,
    );
    expect(await c.stored()).toEqual([]);
    // A redelivery past the rolling marks never calls getTrackLink again (it would kill the URL).
    await forget(c.stub, event.id);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
  });

  it("D-188: booking.final_quote_sent texts the price and the final_price page from the real getFinalQuoteLink, once; an approval while the price still waits texts nothing", async () => {
    const c = await routed(SHOPPER, seed.shopperId, seed.quotedBookingId, "B4830");
    const event = bookingEvent("booking.final_quote_sent", {
      bookingId: seed.quotedBookingId,
      ref: "B4830",
      finalAmountCents: 18000,
    });
    c.failSend();
    expect(await deliver(event)).toEqual(["retry 10s"]);
    const kept = (await c.stored()) as unknown as [string, { url: string }][];
    const url = kept[0]?.[1].url ?? "none";
    expect(url).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.text).toBe(
      `Fix-It sent the final price for booking B4830. Price $180.00. Tax $0.00. Service fee $2.50. Total $182.50. That's $81.00 more than you approved: you'd pay the extra by secure link after approving. Nothing more is charged without your OK. You can also ask to talk to a person. Approve or decline it on our secure page: ${url}`,
    );
    await forget(c.stub, event.id);
    expect(await deliver(event)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    // An approval event while order-booking still has the price waiting: getFinalQuoteLink answers
    // the page's link, not a pay link, so nothing is texted (never the wrong link).
    const answered = bookingEvent("booking.final_quote_answered", {
      bookingId: seed.quotedBookingId,
      ref: "B4830",
      answer: "approve",
      revision: 1,
      extraCents: 8100,
    });
    expect(await deliver(answered)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    expect(await c.stored()).toEqual([]);
  });

  it("D-185, D-188: cancel on the real order-booking: work started answers work_started; the pro on the way texts the real late_cancel page", async () => {
    const profile: UserProfile = {
      userId: seed.shopperId,
      language: "en",
      status: "active",
      onboardingStep: "ACTIVE",
      verifiedAt: new Date().toISOString(),
      frozen: false,
    };
    const ctx = (): ToolContext => ({
      state: newState(),
      services: servicesFrom(env),
      now: Date.now(),
      correlationId: uuidv7(),
      keyBase: `ao-it-${uuidv7()}`,
      bookings: true,
      message: { seq: 1, text: "cancel it", at: Date.now() } as never,
      classify: () => Promise.resolve(undefined),
      profile: () => Promise.resolve(profile),
      outgoing: [],
      routes: [],
      log: silentLog,
    });
    const started = ctx();
    const refused = await runTool(
      "cancel",
      JSON.stringify({ ref: "B4829", reason: null }),
      started,
    );
    expect(refused.result).toEqual({
      ok: false,
      error: "work_started",
      kind: "booking",
      ref: "B4829",
      canReportProblem: true,
    });
    expect(started.outgoing).toEqual([]);

    const late = ctx();
    const out = await runTool("cancel", JSON.stringify({ ref: "B4828", reason: null }), late);
    expect(out).toMatchObject({ result: { ok: true, status: "cancel_link_sent" }, endTurn: true });
    expect(late.outgoing).toHaveLength(1);
    expect(late.outgoing[0]?.text).toMatch(
      /^Want me to cancel booking B4828\? You wouldn't get any of the \$101\.50 you paid back\. To cancel, confirm on this secure page with your PIN: https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/,
    );
    expect(late.state.pendingCancel).toBeUndefined();
    // Nothing was cancelled: the page decides.
    const status = await servicesFrom(env).orders?.getStatus(
      { refId: seed.onTheWayBookingId },
      { correlationId: uuidv7() },
    );
    expect(status?.status).toBe("ON_THE_WAY");
  });

  /** An event from auth-security or the wallet, as its outbox writes it (D-058). */
  const fromLane = (def: unknown, data: Record<string, unknown>) =>
    buildEnvelope(
      def as never,
      {
        data,
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
      } as never,
      () => Date.now(),
    ) as { id: string; type: string };

  const SHOPPER = "+16135550178";
  /** The PIN notices' own person (seed.noticeUserId, Toronto): no other test makes them a link. */
  const NOTICE_PHONE = "+16135550192";
  const FAILED_TEXT =
    "The payment for order P4825 didn't go through, so nothing was charged and the order won't go ahead. If you still want it, just tell me and I'll set it up again.";

  it("D-158: pin.locked on auth-security's lane texts a pin_reset link from its real AgentApi; a retry after a failed send texts a fresh token of that link, once; the URL is kept nowhere; never from the inbox", async () => {
    const c = await routed(NOTICE_PHONE, seed.noticeUserId, uuidv7(), "P4827");
    const event = fromLane(authSecurityEvents["pin.locked"], {
      userId: seed.noticeUserId,
      attemptsLeft: 0,
    });
    // On the inbox it is retried into the dead-letter queue, never acted on (D-058).
    expect(await deliver(event, INBOX)).toEqual(["retry 30s"]);
    expect(c.sent).toEqual([]);
    // The link is made, the send fails: retried a minute later, and the URL is not stored.
    c.failSend();
    expect(await deliver(event, FROM_AUTH)).toEqual(["retry 60s"]);
    expect(c.sent).toEqual([]);
    expect(c.failed).toHaveLength(1);
    expect(await c.everything()).not.toContain("/l/");
    // The retry asks again with the same key: the same link with a fresh token (the failed send's
    // URL is dead), texted under a key of its own, so the gateway never drops it as a repeat.
    expect(await deliver(event, FROM_AUTH)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    const url = /https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}/.exec(c.sent[0]?.text ?? "")?.[0];
    if (url === undefined) throw new Error("no link texted");
    expect(c.sent[0]?.text).toContain(`set a new PIN on this secure page: ${url} (expires in `);
    expect(c.failed[0]?.text).not.toContain(url);
    expect(c.sent[0]?.idempotencyKey).toMatch(new RegExp(`^ao-ev-${event.id}:[0-9a-f]{16}:out0$`));
    expect(c.sent[0]?.idempotencyKey).not.toBe(c.failed[0]?.idempotencyKey);
    expect(await c.everything()).not.toContain("/l/");
    // A redelivery once sent is a duplicate: no new token, nothing texted.
    expect(await deliver(event, FROM_AUTH)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    // A second lock while that link lives: auth-security answers CONFLICT, nothing is texted.
    const again = fromLane(authSecurityEvents["pin.locked"], {
      userId: seed.noticeUserId,
      attemptsLeft: 0,
    });
    expect(await deliver(again, FROM_AUTH)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
  });

  it("D-158: pin.reset tells the cap and its end in the customer's own time zone (their address's province, not the store's); someone with no conversation gets nothing", async () => {
    const c = await routed(NOTICE_PHONE, seed.noticeUserId, uuidv7(), "P4827");
    const until = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const event = fromLane(authSecurityEvents["pin.reset"], {
      userId: seed.noticeUserId,
      spendHoldUntil: until,
    });
    expect(await deliver(event, FROM_AUTH)).toEqual(["ack"]);
    const text = render(TEMPLATES["pin.reset_hold"], "en", {
      capCents: RESET_CAP_CENTS,
      until: untilLabel(until, "America/Toronto", "en", Date.now()),
    }).text;
    expect(c.sent).toEqual([{ idempotencyKey: `ao-ev-${event.id}:out0`, text }]);
    const nobody = fromLane(authSecurityEvents["pin.reset"], {
      userId: uuidv7(),
      spendHoldUntil: until,
    });
    expect(await deliver(nobody, FROM_AUTH)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    // After a SIM change the hold is longer than the cap (PIN payments blocked first): never told
    // as a $50 limit.
    const sim = fromLane(authSecurityEvents["pin.reset"], {
      userId: seed.noticeUserId,
      spendHoldUntil: new Date(Date.now() + 96 * 3_600_000).toISOString(),
    });
    expect(await deliver(sim, FROM_AUTH)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
  });

  it("D-158: payment.failed on the wallet's lane is texted once order-booking has failed the order, once per order; a summary still waiting is withdrawn", async () => {
    const c = await routed(SHOPPER, seed.shopperId, seed.failedOrderId, "P4825");
    // After a message of the customer's own: a cancel offer now, a waiting summary later.
    const pending = await runInDurableObject(c.stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<ConversationState>("state");
      const pending = withSummary(Date.now()).state.pending;
      if (s === undefined || pending === undefined) throw new Error("no state");
      // First only a cancel offer for another order, which the customer's next message would answer.
      s.pendingCancel = {
        ref: "P4801",
        refId: uuidv7(),
        refundCents: 1549,
        paidCents: 1549,
        shownAt: Date.now(),
        seq: s.seq,
      };
      s.history = [{ role: "user", content: "garri for pickup please" }];
      s.historyAt = [Date.now()];
      await ctx.storage.put("state", s);
      return pending;
    });
    const failed = fromLane(walletPaymentsEvents["payment.failed"], {
      userId: seed.shopperId,
      refType: "order",
      refId: seed.failedOrderId,
      amountCents: 1549,
      method: "link",
      reasonCode: "too_many_declines",
    });
    expect(await deliver(failed, INBOX)).toEqual(["retry 30s"]);
    expect(c.sent).toEqual([]);
    const state = () =>
      runInDurableObject(c.stub, async (_i: ConversationDO, ctx) =>
        ctx.storage.get<ConversationState>("state"),
      );
    // Withdrawn before the text goes (D-158 item 3): even when the send fails and the event waits
    // a minute for its retry, the customer's "yes" finds nothing to answer. A cancel offer alone:
    c.failSend();
    expect(await deliver(failed, FROM_WALLET)).toEqual(["retry 60s"]);
    expect(c.sent).toEqual([]);
    expect((await state())?.pendingCancel).toBeUndefined();
    // A summary alone (shown meanwhile, after the customer's own message):
    await runInDurableObject(c.stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<ConversationState>("state");
      if (s === undefined) throw new Error("no state");
      s.pending = { ...pending, seq: s.seq };
      await ctx.storage.put("state", s);
    });
    c.failSend();
    expect(await deliver(failed, FROM_WALLET)).toEqual(["retry 60s"]);
    expect(c.sent).toEqual([]);
    expect((await state())?.pending).toBeUndefined();
    // P4825 is FAILED at order-booking (its real getStatus): texted, in the model's history.
    expect(await deliver(failed, FROM_WALLET)).toEqual(["ack"]);
    expect(c.sent).toEqual([{ idempotencyKey: `ao-ev-${failed.id}:out0`, text: FAILED_TEXT }]);
    const after = await state();
    expect(after?.history.at(-1)).toEqual({ role: "assistant", content: FAILED_TEXT });
    // The waiting summary is withdrawn (D-158 item 3): no reply to this text, nor any later one,
    // can approve it; only a summary sent after it can be.
    expect(after?.pending).toBeUndefined();
    expect(await deliver(failed, FROM_WALLET)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    // Another payment.failed for the same order (a second event): not told twice, even once 60
    // other marks have pushed this one out of the rolling `recent`.
    await runInDurableObject(c.stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<ConversationState>("state");
      if (s === undefined) throw new Error("no state");
      s.recent = [...s.recent, ...Array.from({ length: 60 }, (_, i) => `ev:filler-${String(i)}`)];
      await ctx.storage.put("state", s);
    });
    const twice = fromLane(walletPaymentsEvents["payment.failed"], {
      userId: seed.shopperId,
      refType: "order",
      refId: seed.failedOrderId,
      amountCents: 1549,
      method: "link",
      reasonCode: "async_payment_failed",
    });
    expect(await deliver(twice, FROM_WALLET)).toEqual(["ack"]);
    expect(c.sent).toHaveLength(1);
    // The customer answers "yes please": no summary waits, so no consent path approves anything.
    const reply = await c.stub.receive({
      phoneE164: SHOPPER,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "yes please",
        redactions: [],
      },
    });
    expect(reply.path).not.toBe("consent_fast_path");
    expect(reply.outgoing.map((m) => m.text).join(" ")).not.toContain("/l/");
  });

  it("D-158 item 5: payment.failed for an order still AWAITING_PAYMENT waits 60 s for order-booking, also on the last try; a CONFIRMED order is never told", async () => {
    const c = await routed(SHOPPER, seed.shopperId, seed.awaitingOrderId, "P4826");
    const waiting = fromLane(walletPaymentsEvents["payment.failed"], {
      userId: seed.shopperId,
      refType: "order",
      refId: seed.awaitingOrderId,
      amountCents: 1549,
      method: "link",
      reasonCode: "async_payment_failed",
    });
    expect(await deliver(waiting, FROM_WALLET)).toEqual(["retry 60s"]);
    const logged = vi.spyOn(console, "log");
    expect(await deliver(waiting, FROM_WALLET, 5)).toEqual(["retry 60s"]);
    // The last delivery tells ops: an error, then the dead-letter queue.
    expect(logged.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(
      /"level":"error","message":"payment_failed_unconfirmed"/,
    );
    logged.mockRestore();
    expect(c.sent).toEqual([]);
    // seed.orderId is CONFIRMED (its link was paid): the wallet's event fails nothing there.
    const confirmed = await routed("+16135550161", seed.userId, seed.orderId, seed.orderRef);
    const late = fromLane(walletPaymentsEvents["payment.failed"], {
      userId: seed.userId,
      refType: "order",
      refId: seed.orderId,
      amountCents: seed.orderTotalCents,
      method: "link",
      reasonCode: "too_many_declines",
    });
    expect(await deliver(late, FROM_WALLET)).toEqual(["ack"]);
    expect(confirmed.sent).toEqual([]);
  });

  /** A verified customer's profile, as user-service's getByPhone gives it to a turn. */
  const vaultContext = (userId: string, services = servicesFrom(env)): ToolContext => ({
    state: newState(),
    services,
    now: Date.now(),
    correlationId: uuidv7(),
    keyBase: `ao-it-${uuidv7()}`,
    bookings: true,
    message: { seq: 1, text: "show me my vault", at: Date.now() } as never,
    classify: () => Promise.resolve(undefined),
    profile: () =>
      Promise.resolve({
        userId,
        language: "en",
        status: "active",
        onboardingStep: "VERIFIED",
        verifiedAt: new Date().toISOString(),
        frozen: false,
      } satisfies UserProfile),
    outgoing: [],
    routes: [],
    log: silentLog,
  });

  it("step 7c: show_vault texts the Vault link the real wallet gets from auth-security (15 minutes), never to the model; a redelivered turn re-keys it", async () => {
    const ctx = vaultContext(seed.vaultUserId);
    const out = await runTool("show_vault", "{}", ctx);
    expect(out).toEqual({ result: { ok: true, status: "link_sent" }, endTurn: true });
    expect(JSON.stringify(out)).not.toContain("/l/");
    expect(ctx.outgoing).toHaveLength(1);
    expect(ctx.outgoing[0]?.source).toBe("vault.link");
    const url = ctx.outgoing[0]?.linkButton?.url ?? "none";
    expect(url).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    expect(ctx.outgoing[0]?.text).toContain(
      `Here's your Vault, with your saved cards and Dovo Points: ${url} (expires in `,
    );
    expect(ctx.outgoing[0]?.text).toMatch(/\(expires in 1[45] min\)/);
    // The same inbound message again (the turn redelivered): the same link with a fresh token.
    const again: ToolContext = { ...ctx, outgoing: [] };
    expect((await runTool("show_vault", "{}", again)).result).toEqual({
      ok: true,
      status: "link_sent",
    });
    const second = again.outgoing[0]?.linkButton?.url ?? "none";
    expect(second).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(url);
  });

  it("step 7c: a locked PIN keeps the Vault closed (pin_locked, nothing texted); VAULT_ENABLED off asks nothing", async () => {
    const locked = vaultContext(seed.lockedUserId);
    expect((await runTool("show_vault", "{}", locked)).result).toEqual({
      ok: false,
      error: "pin_locked",
    });
    expect(locked.outgoing).toEqual([]);
    const off = vaultContext(seed.vaultUserId, servicesFrom({ ...env, VAULT_ENABLED: "false" }));
    expect((await runTool("show_vault", "{}", off)).result).toEqual({
      ok: false,
      error: "vault_unavailable",
    });
    expect(off.outgoing).toEqual([]);
  });

  it("step 7c: user.verified offers the Vault only once user-service moves the person to VAULT_OFFERED; the real one refuses it until step 8, so nothing is sent", async () => {
    const c = await routed("+16135550193", seed.vaultUserId, uuidv7(), "P4829");
    const verified = fromLane(userServiceEvents["user.verified"], {
      userId: seed.vaultUserId,
      verifiedAt: new Date().toISOString(),
    });
    // user-service publishes to this service's inbox: on a lane it is refused (D-058).
    expect(await deliver(verified, FROM_AUTH)).toEqual(["retry 30s"]);
    const logged = vi.spyOn(console, "log");
    expect(await deliver(verified, INBOX)).toEqual(["ack"]);
    expect(logged.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(
      /"outcome":"not_offered"[^\n]*"message":"vault_offer"/,
    );
    logged.mockRestore();
    expect(c.sent).toEqual([]);
    // Nothing of the refused offer is left in the conversation.
    expect(await c.everything()).not.toContain("vault-offer");
  });

  it("refund.issued is taken from the wallet's lane alone (D-058)", async () => {
    const c = await routed(SHOPPER, seed.shopperId, seed.failedOrderId, "P4825");
    const refund = fromLane(walletPaymentsEvents["refund.issued"], {
      refundId: uuidv7(),
      userId: seed.shopperId,
      refType: "order",
      refId: seed.failedOrderId,
      amountCents: 899,
      destination: "card",
      reasonKind: "item_issue",
    });
    expect(await deliver(refund, INBOX)).toEqual(["retry 30s"]);
    expect(c.sent).toEqual([]);
    expect(await deliver(refund, FROM_WALLET)).toEqual(["ack"]);
    expect(c.sent).toEqual([
      {
        idempotencyKey: `ao-ev-${refund.id}:out0`,
        text: "I refunded $8.99 for order P4825 to your card. It can take 5 to 10 business days to show.",
      },
    ]);
  });

  it("cancel: order-booking's real refund quote, then the confirmed cancellation (full refund)", async () => {
    const profile: UserProfile = {
      userId: seed.userId,
      language: "en",
      status: "active",
      onboardingStep: "ACTIVE",
      verifiedAt: new Date().toISOString(),
      frozen: false,
    };
    const state = newState();
    const ctx: ToolContext = {
      state,
      services: servicesFrom(env),
      now: Date.now(),
      correlationId: uuidv7(),
      keyBase: `ao-it-${uuidv7()}`,
      bookings: true,
      message: { seq: 1, text: "cancel D4821", at: Date.now() } as never,
      classify: () => Promise.resolve(undefined),
      profile: () => Promise.resolve(profile),
      outgoing: [],
      routes: [],
      log: silentLog,
    };
    // Someone else's order is not found (order-booking checks the owner).
    const other = await runTool("cancel", JSON.stringify({ ref: seed.orderRef, reason: null }), {
      ...ctx,
      outgoing: [],
      routes: [],
      profile: () => Promise.resolve({ ...profile, userId: uuidv7() }),
    });
    expect(other.result).toEqual({ ok: false, error: "not_found" });

    const quote = await runTool(
      "cancel",
      JSON.stringify({ ref: seed.orderRef, reason: null }),
      ctx,
    );
    expect(quote).toMatchObject({ result: { ok: true, status: "refund_shown" }, endTurn: true });
    expect(ctx.outgoing.map((m) => m.source)).toEqual(["cancel.confirm"]);
    expect(ctx.routes).toEqual([{ refId: seed.orderId, refType: "order", ref: seed.orderRef }]);
    expect(state.pendingCancel).toMatchObject({
      refId: seed.orderId,
      refundCents: seed.orderTotalCents,
      paidCents: seed.orderTotalCents,
    });

    const offer = state.pendingCancel;
    if (offer === undefined) throw new Error("no offer");
    const said = await cancelConfirmed(offer, ctx);
    expect(said?.map((m) => m.source)).toEqual(["order.cancelled"]);
    const status = await servicesFrom(env).orders?.getStatus(
      { refId: seed.orderId },
      { correlationId: uuidv7() },
    );
    expect(status?.status).toBe("CANCELLED");
    // A repeat (the same offer's key) cancels once and says the same.
    expect((await cancelConfirmed(offer, ctx))?.map((m) => m.source)).toEqual(["order.cancelled"]);
  });

  it("user.closed erases the user's conversation: its logs, routes, row and the Durable Object", async () => {
    const phone = "+16135550162";
    const stub = await help(phone);
    const doKey = stub.id.toString();
    const userId = uuidv7();
    await db().transaction(async (tx) => {
      await touchConversation(tx, { id: uuidv7(), doKey, userId, at: new Date() });
    });
    const event = buildEnvelope(
      userServiceEvents["user.closed"],
      {
        data: {
          userId,
          mode: "delete",
          closedAt: new Date().toISOString(),
          erasureDueAt: new Date().toISOString(),
        },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
      } as never,
      () => Date.now(),
    );
    expect(await deliver(event)).toEqual(["ack"]);
    expect(await rows("select 1 from agent.conversations where do_key = $1", [doKey])).toEqual([]);
    const left = await runInDurableObject(
      stub,
      async (_i: ConversationDO, ctx) => (await ctx.storage.list()).size,
    );
    expect(left).toBe(0);
    // Once per event.
    expect(await deliver(event)).toEqual(["ack"]);
  });

  it("the outbox: runs that overlap send each event once; a run with nothing due sends nothing", async () => {
    const arrived: string[] = [];
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const bindings = (wait?: Promise<void>) => ({
      TO_ADMIN: {
        send: async (body: unknown) => {
          await wait;
          arrived.push((body as { id: string }).id);
        },
      },
      TO_NOTIFICATION: { send: () => Promise.resolve() },
      TO_USER_SERVICE: { send: () => Promise.resolve() },
    });
    // What the tests before this left behind goes first.
    await publish(db(), bindings());
    arrived.length = 0;

    const ids = await db().transaction(async (tx) => {
      const out: string[] = [];
      for (let i = 0; i < 5; i++) {
        const event = await writeEvent(tx, outbox, agentOrchestratorEvents["handoff.requested"], {
          data: { userId: uuidv7(), conversationId: uuidv7(), reason: "user_asked" },
          actor: { kind: "agent" },
          correlationId: uuidv7(),
          idempotencyKey: `it-${uuidv7()}`,
        });
        out.push(event.id);
      }
      return out;
    });
    // Three runs at once, every send held open: the rows are shared out, none is taken twice.
    const together = [1, 2, 3].map(() => publish(db(), bindings(gate)));
    await vi.waitFor(async () => {
      const claimed = await rows(
        "select 1 from agent.outbox where id = any($1::uuid[]) and claimed_until > now() + interval '14 minutes'",
        [ids],
      );
      expect(claimed).toHaveLength(5);
    });
    // The next minute's run while they are still sending, as the cron starts it.
    expect(await publish(db(), bindings())).toEqual({ sent: 0, failed: 0 });
    open();
    const results = await Promise.all(together);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(5);
    expect(arrived.sort()).toEqual([...ids].sort());
    expect(await rows("select 1 from agent.outbox where id = any($1::uuid[])", [ids])).toEqual([]);
    expect(await publish(db(), bindings())).toEqual({ sent: 0, failed: 0 });
  });

  it("retention: a conversation untouched for 12 months goes, with its logs", async () => {
    const stub = await help("+16135550163");
    const doKey = stub.id.toString();
    await runRetention(db(), Date.now(), silentLog);
    expect(await rows("select 1 from agent.conversations where do_key = $1", [doKey])).toHaveLength(
      1,
    );
    await runRetention(db(), Date.now() + RETAIN_MS + 60_000, silentLog);
    expect(await rows("select 1 from agent.conversations where do_key = $1", [doKey])).toEqual([]);
  });
});
