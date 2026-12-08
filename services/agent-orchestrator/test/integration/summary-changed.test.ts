import { walletPaymentsMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import type { ConversationDO } from "../../src/conversation";
import { hyperdriveConnect, postgresDb } from "../../src/db";
import { uuidv7 } from "../../src/lib/ids";
import { servicesFrom } from "../../src/services";
import { handleFor, newState } from "../../src/state";
import type { ConversationState } from "../../src/state";
import { runTool } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import { silentLog } from "../helpers";
import type { Integration } from "./global-setup";

/**
 * D-152: order-booking answers SUMMARY_CHANGED (the wallet's LINK_EXPIRED among its causes) and
 * closes the summary (EXPIRED, `link_expired`). Our code drops the stale summary and makes the
 * same draft again, whose summary the customer approves again (golden rule 8). Real Workers:
 * order-booking, wallet (PAY_LINK_MODE=embedded, Stripe's test mode), auth-security, vendor,
 * catalogue and user. The seeded part: the earlier YES's link is made under order-booking's key
 * format (`<id>:order:link:<hash>`, its src/orders.ts) through the wallet's order-booking door
 * and then marked used in auth-security's table, as a link whose answer never reached the order
 * (order-booking's own test/bindings/flows.test.ts does the same).
 */

const setup: Integration = inject("integration");
const doors = env as unknown as Record<string, unknown>;
const STRIPE = doors["STRIPE_SANDBOX"] === "1";
const skip =
  setup.skip ?? (STRIPE ? undefined : "no TEST_STRIPE_SECRET_KEY or TEST_STRIPE_KEY_FILE");
const PAYER = "+16135550191";

const wallet = createRpcClient(walletPaymentsMethods, doors["WALLET_IT"] as never, {
  caller: "order-booking-service",
  methods: ["createPaymentLink"],
});

function payer(state = newState(), text = "yes"): ToolContext {
  const services = servicesFrom(env);
  return {
    state,
    services,
    now: Date.now(),
    correlationId: uuidv7(),
    keyBase: `ao-it-${uuidv7()}`,
    bookings: true,
    message: { from: "customer", seq: state.seq + 1, kind: "text", text },
    classify: () => Promise.resolve(undefined),
    profile: () =>
      services.user?.getByPhone({ phoneE164: PAYER }, { correlationId: uuidv7() }) ??
      Promise.resolve(undefined),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

/** The customer's next message, after everything our code sent. */
const next = (ctx: ToolContext, text = "yes"): ToolContext => {
  ctx.state.seq = Math.max(ctx.state.seq, ctx.state.pending?.seq ?? 0) + 1;
  return { ...payer(ctx.state, text), keyBase: `ao-it-${uuidv7()}` };
};

describe.skipIf(skip !== undefined)(`a summary changed under the YES (${skip ?? "real"})`, () => {
  if (setup.skip !== undefined) return;
  const { seed } = setup;

  /** An earlier YES's link, made under order-booking's key, then used: the wallet can't mint it again. */
  async function linkUsedUp(
    ref: { refType: "order" | "booking"; refId: string },
    amountCents: number,
    summaryHash: string,
    slotEndsAt?: string,
  ) {
    await wallet.createPaymentLink(
      {
        userId: seed.payerId,
        ...ref,
        amountCents,
        part: "order",
        summaryHash,
        ...(slotEndsAt === undefined ? {} : { slotEndsAt }),
        idempotencyKey: `${ref.refId}:order:link:${summaryHash}`,
      },
      { correlationId: uuidv7() },
    );
    const used = await postgresDb(hyperdriveConnect(doors["AUTH_DB"] as Hyperdrive)).transaction(
      async (tx) =>
        tx.query(
          `update authsec.secure_links set used_at = now()
           where purpose = 'pay_link' and ref_id = $1 and used_at is null returning id`,
          [ref.refId],
        ),
    );
    expect(used).toHaveLength(1);
  }

  async function orderDrafted(ctx: ToolContext) {
    const found = await runTool("search_products", '{"query":"garri","fulfilment":"pickup"}', ctx);
    const [hit] = (found.result["items"] ?? []) as { item: string; store: string }[];
    if (hit === undefined) throw new Error("no search result");
    const args = JSON.stringify({
      vendorId: hit.store,
      items: [{ productId: hit.item, qty: 1 }],
      fulfilment: "pickup",
      addressId: null,
      deliveryQuoteId: null,
    });
    const out = await runTool("create_order_draft", args, ctx);
    expect(out.result).toEqual({ ok: true, status: "summary_sent" });
    const pending = ctx.state.pending;
    const draftId = pending === undefined ? undefined : ctx.state.handles[pending.draft];
    if (pending === undefined || draftId === undefined) throw new Error("no summary");
    return { args, pending, draftId };
  }

  const statusOf = async (refId: string) =>
    servicesFrom(env).orders?.getStatus(
      { refId, userId: seed.payerId },
      { correlationId: uuidv7() },
    );

  /** Our code made the draft again: a new summary, sent after the yes, waits for its own approval. */
  function redrafted(state: ConversationState, before: { draft: string }) {
    const fresh = state.pending;
    if (fresh === undefined) throw new Error("no new summary");
    expect(fresh.draft).not.toBe(before.draft);
    return fresh;
  }

  it("the model's confirm_order: the stale summary dropped, the same draft made again, and only a later yes gets a live link", async () => {
    const ctx = payer();
    const { pending, draftId } = await orderDrafted(ctx);
    await linkUsedUp({ refType: "order", refId: draftId }, pending.totalCents, pending.summaryHash);

    const yes = next(ctx);
    const out = await runTool("confirm_order", JSON.stringify({ draftId: pending.draft }), yes);
    expect(out.result).toEqual({
      ok: false,
      error: "summary_changed",
      kind: "order",
      newDraft: { ok: true, status: "summary_sent" },
    });
    expect(out.endTurn).toBe(true);
    // The new summary only: no link.
    expect(yes.outgoing.map((m) => m.source)).toEqual(["summary.product"]);
    expect((await statusOf(draftId))?.status).toBe("EXPIRED");
    const fresh = redrafted(ctx.state, pending);
    expect(fresh.totalCents).toBe(pending.totalCents);
    expect((await statusOf(String(ctx.state.handles[fresh.draft])))?.status).toBe("SUMMARY_SHOWN");

    // The same "yes" never approves the new summary: only a message after it does.
    const sameYes = { ...yes, outgoing: [] };
    expect(
      (await runTool("confirm_order", JSON.stringify({ draftId: fresh.draft }), sameYes)).result,
    ).toMatchObject({ ok: false, error: "not_approved" });
    const approve = next(ctx);
    const paid = await runTool("confirm_order", JSON.stringify({ draftId: fresh.draft }), approve);
    expect(paid.result).toEqual({ ok: true, status: "link_sent" });
    expect(approve.outgoing[0]?.source).toBe("confirm.pay_link");
    expect(approve.outgoing[0]?.linkButton?.url).toMatch(/^https:\/\/heydovo\.test\/l\/[\w-]+$/);
  });

  it("INVALID_TRANSITION on a summary already closed (a second yes): the same recovery", async () => {
    const ctx = payer();
    const { pending, draftId } = await orderDrafted(ctx);
    await linkUsedUp({ refType: "order", refId: draftId }, pending.totalCents, pending.summaryHash);
    // An earlier try whose answer was lost closed the summary at order-booking; ours still waits.
    const orders = servicesFrom(env).orders;
    await expect(
      orders?.requestConfirmation(
        { draftId, summaryHash: pending.summaryHash, idempotencyKey: `it-${uuidv7()}` },
        { correlationId: uuidv7() },
      ),
    ).rejects.toMatchObject({ code: "SUMMARY_CHANGED" });
    expect(ctx.state.pending?.draft).toBe(pending.draft);

    const yes = next(ctx);
    const out = await runTool("confirm_order", JSON.stringify({ draftId: pending.draft }), yes);
    expect(out.result).toMatchObject({
      ok: false,
      error: "summary_changed",
      kind: "order",
      newDraft: { ok: true, status: "summary_sent" },
    });
    expect(yes.outgoing.map((m) => m.source)).toEqual(["summary.product"]);
    redrafted(ctx.state, pending);
  });

  it("the fast path's yes: the new summary goes out at once, never a stale one or error.generic", async () => {
    const ctx = payer();
    const { pending, draftId } = await orderDrafted(ctx);
    await linkUsedUp({ refType: "order", refId: draftId }, pending.totalCents, pending.summaryHash);
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(PAYER));
    await runInDurableObject(stub, async (_i: ConversationDO, c) => {
      await c.storage.put("state", {
        ...ctx.state,
        seq: pending.seq,
        welcomed: true,
        userId: seed.payerId,
      } satisfies ConversationState);
    });
    const out = await stub.receive({
      phoneE164: PAYER,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "Yes",
        redactions: [],
      },
    });
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["summary.product"]);
    const state = await runInDurableObject(stub, async (_i: ConversationDO, c) =>
      c.storage.get<ConversationState>("state"),
    );
    if (state === undefined) throw new Error("no state");
    const fresh = redrafted(state, pending);
    // A yes after the new summary only: the "Yes" that met the change was before it.
    expect(fresh.seq).toBeGreaterThanOrEqual(state.seq);
    const result = state.history.find(
      (m) => m.role === "tool" && m.tool_call_id === `fast_${String(pending.seq + 1)}`,
    );
    expect(result?.content).toContain('"error":"summary_changed"');
    expect(result?.content).toContain('"status":"summary_sent"');
  });

  it("a booking: the stale summary dropped; its time, still held, answers slot_taken with other times for the model", async () => {
    const ctx = payer();
    const vendor = servicesFrom(env).vendor;
    const { slots } = (await vendor?.getAvailability(
      {
        vendorId: seed.tradeId,
        range: {
          from: new Date(Date.now() + 4 * 86_400_000).toISOString(),
          to: new Date(Date.now() + 6 * 86_400_000).toISOString(),
        },
      },
      { correlationId: uuidv7() },
    )) ?? { slots: [] };
    const [slot] = slots;
    if (slot === undefined) throw new Error("no free slot in 5 days");
    const args = JSON.stringify({
      vendorId: handleFor(ctx.state, "pro", seed.tradeId),
      serviceId: handleFor(ctx.state, "service", seed.tradeServiceId),
      at: slot.startsAt,
      addressId: null,
      description: "The kitchen tap drips.",
      quoteId: null,
    });
    expect((await runTool("create_booking_draft", args, ctx)).result).toEqual({
      ok: true,
      status: "summary_sent",
    });
    const pending = ctx.state.pending;
    const draftId = pending === undefined ? undefined : ctx.state.handles[pending.draft];
    if (pending === undefined || draftId === undefined) throw new Error("no summary");
    await linkUsedUp(
      { refType: "booking", refId: draftId },
      pending.totalCents,
      pending.summaryHash,
      slot.endsAt,
    );

    const yes = next(ctx);
    const out = await runTool("confirm_booking", JSON.stringify({ draftId: pending.draft }), yes);
    // The YES held the slot at vendor-service, and nothing releases it yet (no releaseSlot).
    expect(out.result).toMatchObject({
      ok: false,
      error: "summary_changed",
      kind: "booking",
      newDraft: { ok: false, error: "slot_taken" },
    });
    expect(out.endTurn).toBeUndefined();
    expect(yes.outgoing).toEqual([]);
    const times = (out.result["newDraft"] as { freeSlots: { at: string }[] }).freeSlots;
    expect(times.map((t) => t.at)).not.toContain(slot.startsAt);
    expect(ctx.state.pending).toBeUndefined();
    expect((await statusOf(draftId))?.status).toBe("EXPIRED");
  });
});
