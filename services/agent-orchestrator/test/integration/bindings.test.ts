import { deliveryServiceEvents, orderBookingEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import type { ConversationDO } from "../../src/conversation";
import { hyperdriveConnect, insertRoute, postgresDb, touchConversation } from "../../src/db";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { runRetention } from "../../src/privacy";
import { servicesFrom } from "../../src/services";
import { newState, RETAIN_MS } from "../../src/state";
import { cancelConfirmed, runTool } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import type { UserProfile } from "../../src/types";
import { silentLog } from "../helpers";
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

async function deliver(body: unknown): Promise<string[]> {
  const outcomes: string[] = [];
  await worker.queue(
    {
      queue: "it",
      messages: [
        {
          id: uuidv7(),
          timestamp: new Date(),
          body: JSON.parse(JSON.stringify(body)) as unknown,
          attempts: 1,
          ack: () => outcomes.push("ack"),
          retry: () => outcomes.push("retry"),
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
    let failNext = false;
    await runInDurableObject(stub, (instance: ConversationDO) => {
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        TO_MESSAGING_GATEWAY: {
          send: (m: { idempotencyKey: string; data: { text: string } }) => {
            if (failNext) {
              failNext = false;
              return Promise.reject(new Error("queue down"));
            }
            sent.push({ idempotencyKey: m.idempotencyKey, text: m.data.text });
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    const stored = () =>
      runInDurableObject(stub, async (_i: ConversationDO, ctx) => [
        ...(await ctx.storage.list<string>({ prefix: "track:" })).entries(),
      ]);
    return { stub, sent, stored, failSend: () => (failNext = true) };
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
    expect(await deliver(event)).toEqual(["retry"]);
    expect(c.sent).toEqual([]);
    const kept = await c.stored();
    expect(kept.map(([key]) => key)).toEqual([`track:${event.id}`]);
    const url = kept[0]?.[1] ?? "none";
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
    // B4823 is the shopper's booking: getStatus finds it for them, getTrackLink answers NOT_FOUND.
    const c = await routed("+16135550178", seed.shopperId, seed.bookingId, "B4823");
    expect(await deliver(pickedUp(seed.bookingId))).toEqual(["ack"]);
    expect(c.sent).toEqual([]);
    expect(await c.stored()).toEqual([]);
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
