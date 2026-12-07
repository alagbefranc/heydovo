import { RpcError } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { servicesFrom } from "../src/services";
import { runTool } from "../src/tools";
import type { ToolContext } from "../src/tools";
import type { UserProfile } from "../src/types";
import { HASH, silentLog, withSummary } from "./helpers";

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

type Answer = Error | { pinLinkUrl?: string; payLinkUrl?: string };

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
      ...next,
      expiresAt: new Date(NOW + 10 * 60_000).toISOString(),
    });
  };
  return {
    calls,
    client: { requestConfirmation: answer, requestBookingConfirmation: answer },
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
    expect(a?.idempotencyKey).toBe(`confirm:${a?.draftId ?? ""}:${HASH}`);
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
    expect(call?.idempotencyKey).toBe(`confirm:${call?.draftId ?? ""}:${HASH}`);
  });

  it("the key stays within the contract's IdempotencyKey for any draft and summary", () => {
    const longest = `confirm:${"f".repeat(8)}-${"f".repeat(4)}-${"f".repeat(4)}-${"f".repeat(4)}-${"f".repeat(12)}:${"f".repeat(64)}`;
    expect(longest).toMatch(IDEMPOTENCY_KEY);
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
