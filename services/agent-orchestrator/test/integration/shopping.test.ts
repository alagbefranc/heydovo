import { SETTINGS_KV_KEY } from "@heydovo/contracts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import type { ConversationDO } from "../../src/conversation";
import { hyperdriveConnect, insertRoute, postgresDb, touchConversation } from "../../src/db";
import { uuidv7 } from "../../src/lib/ids";
import { servicesFrom } from "../../src/services";
import { handleFor, newState } from "../../src/state";
import type { ConversationState } from "../../src/state";
import { runTool } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import { silentLog } from "../helpers";
import type { Integration } from "./global-setup";

/**
 * Shopping over the real bindings: catalogue-quotes' search, vendor-service's pickup location,
 * user-service's addresses, delivery-service's quote (Uber Direct's test app, when its file is
 * given) and order-booking's createDraft; and a number that changes hands (D-135 item 3). No model.
 */

const setup: Integration = inject("integration");
const skip = setup.skip;
const SHOPPER = "+16135550178";
const db = () => postgresDb(hyperdriveConnect(env.HYPERDRIVE));
const rows = async (sql: string, params: unknown[] = []) =>
  db().transaction(async (tx) => tx.query(sql, params));

function shopper(state = newState()): ToolContext {
  const services = servicesFrom(env);
  return {
    state,
    services,
    now: Date.now(),
    correlationId: uuidv7(),
    keyBase: `ao-it-${uuidv7()}`,
    message: { from: "customer", seq: state.seq + 1, kind: "text", text: "garri" },
    classify: () => Promise.resolve(undefined),
    profile: () =>
      services.user?.getByPhone({ phoneE164: SHOPPER }, { correlationId: uuidv7() }) ??
      Promise.resolve(undefined),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

describe.skipIf(skip !== undefined)(`shopping over real bindings (${skip ?? "real"})`, () => {
  if (setup.skip !== undefined) return;
  const { seed } = setup;

  async function searched(): Promise<{
    ctx: ToolContext;
    item: string;
    store: string;
    location: string;
  }> {
    const ctx = shopper();
    const out = await runTool("search_products", '{"query":"garri","fulfilment":"pickup"}', ctx);
    const [hit] = (out.result["items"] ?? []) as {
      item: string;
      store: string;
      location: string;
    }[];
    if (hit === undefined) throw new Error("no search result");
    return { ctx, ...hit };
  }

  it("search gives a location handle and keeps the item's price and store", async () => {
    const { ctx, item, store, location } = await searched();
    expect([item, store, location]).toEqual(["item_1", "store_1", "location_1"]);
    expect(ctx.state.prices?.[seed.productId]).toEqual({
      priceCents: 1299,
      locationId: seed.locationId,
      vendorId: seed.vendorId,
    });
  });

  it("create_order_draft: the code's checks, then order-booking's real createDraft", async () => {
    const { ctx, item, store } = await searched();
    const draft = (over: object) =>
      runTool(
        "create_order_draft",
        JSON.stringify({
          vendorId: store,
          items: [{ productId: item, qty: 2 }],
          fulfilment: "pickup",
          addressId: null,
          deliveryQuoteId: null,
          ...over,
        }),
        { ...ctx, outgoing: [] },
      );
    const other = handleFor(ctx.state, "store", uuidv7());
    expect((await draft({ vendorId: other })).result).toEqual({
      ok: false,
      error: "one_store_per_order",
    });
    expect((await draft({ fulfilment: "delivery" })).result).toEqual({
      ok: false,
      error: "quote_first",
    });
    // order-booking prices a draft with catalogue-quotes' getProducts, which it does not call yet
    // (its CLAUDE.md, shortcut): the draft fails closed and no summary is sent.
    const out = await draft({});
    expect(out.result).toEqual({ ok: false, error: "unavailable" });
    expect(ctx.state.pending).toBeUndefined();
  });

  it.skipIf(setup.uberSkip !== undefined)(
    `get_delivery_quote: the store's real pickup address, the default address, Uber's test app (${setup.uberSkip ?? "live"})`,
    async () => {
      // delivery-service's settings (admin-service writes them; the defaults are enough here).
      await (env as unknown as { DELIVERY_CONFIG_IT: KVNamespace }).DELIVERY_CONFIG_IT.put(
        SETTINGS_KV_KEY,
        "{}",
      );
      const { ctx, item, location } = await searched();
      const out = await runTool(
        "get_delivery_quote",
        JSON.stringify({
          locationId: location,
          addressId: null,
          items: [{ productId: item, qty: 1 }],
        }),
        ctx,
      );
      // A real quote from Uber's test app; the model is told no fee (the summary has the real one).
      expect(out.result).toEqual({
        ok: true,
        quote: "quote_1",
        address: "address_1",
        arrivesInMinutes: expect.any(Number) as number,
      });
    },
  );

  it("a number that changes hands starts fresh, and the earlier person's row, logs and routes go (D-135)", async () => {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(SHOPPER));
    const doKey = stub.id.toString();
    const earlier = uuidv7();
    const oldId = uuidv7();
    const orderId = uuidv7();
    await db().transaction(async (tx) => {
      await touchConversation(tx, { id: oldId, doKey, userId: earlier, at: new Date() });
      await insertRoute(tx, {
        refId: orderId,
        refType: "order",
        ref: "D9001",
        conversationId: oldId,
        at: new Date(),
      });
    });
    await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      await ctx.storage.put("conversationId", oldId);
      await ctx.storage.put("state", {
        ...newState(),
        seq: 4,
        userId: earlier,
        history: [{ role: "user", content: "my old order" }],
        handles: { draft_1: uuidv7() },
        welcomed: true,
      } satisfies ConversationState);
    });
    // A hidden PIN: a path that loads the account and calls no model.
    const out = await stub.receive({
      phoneE164: SHOPPER,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "[PIN]",
        redactions: ["pin"],
      },
    });
    expect(out.path).toBe("secret");
    const state = await runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    expect(state).toMatchObject({ userId: seed.shopperId, history: [], handles: {} });
    expect(state?.welcomed).toBeUndefined();
    expect(await rows("select ref_id from agent.routes where ref_id = $1", [orderId])).toEqual([]);
    // The earlier person's row is gone, with its logs and routes.
    expect(await rows("select id from agent.conversations where id = $1", [oldId])).toEqual([]);
    const [current] = await rows("select user_id from agent.conversations where do_key = $1", [
      doKey,
    ]);
    expect(current?.["user_id"]).toBe(seed.shopperId);
  });
});
