import { RpcError } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { ConversationDO } from "../src/conversation";
import { servicesFrom } from "../src/services";
import { runTool } from "../src/tools";
import type { ToolContext } from "../src/tools";
import type { UserProfile } from "../src/types";
import { HASH, received, silentLog, withSummary } from "./helpers";

/**
 * The confirm tools' keys (D-164, owner 2026-12-07: order-booking keeps no link URL in its stored
 * answers, so a repeat of the same key re-mints the link and the earlier URL dies):
 * - order-booking is asked under one key per summary, so a second yes to the same summary is a
 *   repeat of the first (a fresh link for it), never a second confirmation or a link-less answer;
 * - the text carrying the link goes under a key naming the URL, so a turn run again whose repeat
 *   brings a new URL sends it rather than have the gateway drop it as a repeat of the first.
 */

const NOW = Date.parse("2026-12-07T15:00:00Z");
const USER = "0193a4b2-0000-7000-8000-0000000000a1";
const PIN_URL = "https://heydovo.com/l/pin-token-one";
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

const profile: UserProfile = {
  userId: USER,
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  frozen: false,
};

interface ConfirmCall {
  draftId: string;
  summaryHash: string;
  idempotencyKey: string;
}

type Answer = Error | { pinLinkUrl?: string; payLinkUrl?: string; expiresAt?: string };

/** order-booking's confirm methods as a fake: each call recorded, answered in turn. */
function fakeOrders(...answers: Answer[]) {
  const calls: ConfirmCall[] = [];
  const answer = (input: ConfirmCall) => {
    calls.push(input);
    const next = answers.shift() ?? new Error("no more answers");
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve({
      status: "AWAITING_PAYMENT",
      paymentPlan: { walletCents: next.pinLinkUrl === undefined ? 0 : 3447, linkCents: 0 },
      expiresAt: new Date(NOW + 10 * 60_000).toISOString(),
      ...next,
    });
  };
  const statusCalls: string[] = [];
  return {
    calls,
    statusCalls,
    client: {
      requestConfirmation: answer,
      requestBookingConfirmation: answer,
      // The order as order-booking would give it after its summary (pastSummary's read).
      getStatus: (input: { refId: string }) => {
        statusCalls.push(input.refId);
        return Promise.resolve({
          refType: "order",
          refId: input.refId,
          ref: "D4821",
          status: "AWAITING_PAYMENT",
          vendorName: "Real Store",
          timeline: [],
        });
      },
    },
  };
}

function context(
  orders: unknown,
  state: ToolContext["state"],
  keyBase: string,
  seq = 2,
): ToolContext {
  return {
    state,
    services: { ...servicesFrom({}), orders } as never,
    now: NOW,
    correlationId: "0193a4b2-0000-7000-8000-000000000000",
    keyBase,
    bookings: true,
    message: { from: "customer", seq, kind: "text", text: "yes", at: NOW } as never,
    classify: () => Promise.reject(new Error("never classified")),
    profile: () => Promise.resolve(profile),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

const confirm = (draft: string, ctx: ToolContext, tool = "confirm_order") =>
  runTool(tool, JSON.stringify({ draftId: draft, summaryHash: HASH }), ctx);

describe("confirm_order / confirm_booking keys (D-164)", () => {
  it("asks order-booking under one key per summary: a second yes in a new message is a repeat", async () => {
    const { state, draft } = withSummary(NOW - 60_000);
    const orders = fakeOrders(
      new RpcError("order-booking-service.requestConfirmation", "UNAVAILABLE", 503),
      { pinLinkUrl: PIN_URL },
    );
    // The first yes fails (the summary is kept); the customer says yes again in a new message.
    const first = await confirm(draft, context(orders.client, state, "ao-msg-one"));
    expect(first.result).toMatchObject({ ok: false });
    expect(state.pending).toBeDefined();
    const second = await confirm(draft, context(orders.client, state, "ao-msg-two", 3));
    expect(second.result).toEqual({ ok: true, status: "link_sent" });

    expect(orders.calls).toHaveLength(2);
    const [a, b] = orders.calls;
    expect(a?.idempotencyKey).toBe(b?.idempotencyKey);
    // Named by the draft and its summary only: no turn key, so any message's yes repeats it.
    expect(a?.idempotencyKey).toBe(`ao-confirm:${a?.draftId ?? ""}:${HASH}`);
    expect(a?.idempotencyKey).not.toContain("ao-msg");
    expect(a?.idempotencyKey).toMatch(IDEMPOTENCY_KEY);
  });

  it("a booking's yes is keyed the same way", async () => {
    const { state, draft } = withSummary(NOW - 60_000, "booking");
    const orders = fakeOrders({ payLinkUrl: "https://heydovo.com/l/pay-token-one" });
    const out = await confirm(
      draft,
      context(orders.client, state, "ao-msg-one"),
      "confirm_booking",
    );
    expect(out.result).toEqual({ ok: true, status: "link_sent" });
    const call = orders.calls[0];
    expect(call?.idempotencyKey).toBe(`ao-confirm:${call?.draftId ?? ""}:${HASH}`);
  });

  it("a repeat whose link has under a minute left is never texted: the order's status instead", async () => {
    // order-booking answers a repeated key with its stored answer until its own D-164 change, so
    // a second yes long after a lost first answer could bring back a link that has expired.
    const { state, draft } = withSummary(NOW - 60_000);
    const orders = fakeOrders({
      pinLinkUrl: PIN_URL,
      expiresAt: new Date(NOW + 30_000).toISOString(),
    });
    const ctx = context(orders.client, state, "ao-msg-two", 3);
    const out = await confirm(draft, ctx);
    expect(ctx.outgoing).toEqual([]);
    expect(out.result).toMatchObject({ ok: false, error: "awaiting_payment", ref: "D4821" });
    expect(orders.statusCalls).toEqual([orders.calls[0]?.draftId]);
    expect(JSON.stringify(out)).not.toContain("pin-token");
  });

  it("its text is sent under a key naming the link: a turn run again with a re-minted link is sent, not dropped", async () => {
    const run = async (url: string) => {
      const { state, draft } = withSummary(NOW - 60_000);
      const ctx = context(fakeOrders({ pinLinkUrl: url }).client, state, "ao-test-key");
      await confirm(draft, ctx);
      expect(ctx.outgoing).toHaveLength(1);
      expect(ctx.outgoing[0]?.linkButton?.url).toBe(url);
      return ctx.outgoing[0]?.sendKey ?? "none";
    };
    const key = await run(PIN_URL);
    expect(key).toMatch(/^ao-test-key:confirm:[0-9a-f]{16}$/);
    expect(key).toMatch(IDEMPOTENCY_KEY);
    // The same turn key with the re-minted link's new URL: a different send key.
    const rekeyed = await run(`${PIN_URL}-rekeyed`);
    expect(rekeyed).not.toBe(key);
    // The same URL again: the same key, so a true repeat is still dropped by the gateway.
    expect(await run(PIN_URL)).toBe(key);
    // The URL itself is never in the key.
    expect(key).not.toContain("pin-token");
  });
});

describe("a fast-path yes in a whole turn (ConversationDO)", () => {
  it("asks order-booking under the summary's key and sends the link under a key naming it", async () => {
    const phone = "+16135550291";
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    const { state } = withSummary(Date.now() - 60_000);
    const asked: ConfirmCall[] = [];
    const sent: string[] = [];
    await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
      await ctx.storage.put("phone", phone);
      await ctx.storage.put("state", state);
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        USER_SERVICE: {
          getByPhone: () => Promise.resolve(profile),
          listAddresses: () => Promise.resolve({ items: [] }),
        },
        ORDER_BOOKING: {
          requestConfirmation: (input: ConfirmCall) => {
            asked.push(input);
            return Promise.resolve({
              status: "AWAITING_PAYMENT",
              paymentPlan: { walletCents: 3447, linkCents: 0 },
              pinLinkUrl: PIN_URL,
              expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            });
          },
        },
        MESSAGING_GATEWAY: {
          relayModel: () => Promise.reject(new Error("a plain yes never reaches the model")),
        },
        TO_MESSAGING_GATEWAY: {
          send: (m: { idempotencyKey: string }) => {
            sent.push(m.idempotencyKey);
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    const event = received({}, { fromE164: phone, textRedacted: "yes" });
    const out = await stub.receive({
      phoneE164: phone,
      correlationId: event.correlationId,
      inbound: {
        providerMessageId: event.data.providerMessageId,
        type: "text",
        textRedacted: "yes",
        redactions: [],
      },
    });
    expect(out.outgoing.map((m) => m.source)).toEqual(["confirm.pin_link"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.idempotencyKey).toMatch(/^ao-confirm:[0-9a-f-]{36}:a{64}$/);
    expect(asked[0]?.idempotencyKey).toMatch(IDEMPOTENCY_KEY);
    expect(sent).toEqual([expect.stringMatching(/^ao-[0-9a-f]{40}:confirm:[0-9a-f]{16}$/)]);
    const stored = await runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
      JSON.stringify([...(await ctx.storage.list()).entries()]),
    );
    expect(stored).not.toContain("pin-token");
  });
});
