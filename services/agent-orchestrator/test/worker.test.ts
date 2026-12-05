import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { ConversationDO } from "../src/conversation";
import type { ReceiveResult } from "../src/conversation";
import handler from "../src/index";
import { newState } from "../src/state";
import type { ConversationState } from "../src/state";
import { CUSTOMER, received, withSummary } from "./helpers";

/**
 * The Worker and the ConversationDO on workerd with this Worker's real configuration
 * (wrangler.jsonc). messaging-gateway's relay is not running here (vitest.config.ts): every model
 * call fails, which is the "model unavailable" path. Paths with a model are in test/integration.
 */

const worker = handler as ExportedHandler<Env>;

function stubFor(phone: string) {
  return env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
}

async function send(phone: string, data: Record<string, unknown>): Promise<ReceiveResult> {
  const event = received({}, { fromE164: phone, ...data });
  return stubFor(phone).receive({
    phoneE164: phone,
    correlationId: event.correlationId,
    inbound: {
      providerMessageId: event.data.providerMessageId,
      type: event.data.type as "text",
      textRedacted: event.data.textRedacted,
      redactions: event.data.redactions,
      ...(typeof data["buttonId"] === "string" ? { buttonId: data["buttonId"] } : {}),
    },
  });
}

describe("ConversationDO: the checks before any model call", () => {
  it("an emergency gets the safety template first, with no model call", async () => {
    const out = await send("+16135550101", {
      textRedacted: "I smell gas in my kitchen, need a plumber",
    });
    expect(out).toMatchObject({ path: "emergency", modelCalls: 0 });
    expect(out.outgoing[0]?.source).toBe("emergency.safety_first");
    expect(out.outgoing[0]?.text).toMatch(/911/);
  });

  it("a hidden PIN gets secret.exposed_warning and never reaches a model; the reply never repeats it", async () => {
    const out = await send("+16135550102", {
      textRedacted: "my pin is [REDACTED]",
      redactions: ["pin"],
    });
    expect(out).toMatchObject({ path: "secret", modelCalls: 0 });
    expect(out.outgoing[0]?.source).toBe("secret.exposed_warning");
    expect(out.outgoing[0]?.text).not.toMatch(/\d{4}/);
  });

  it("French: a hidden code gets the French template", async () => {
    const out = await send("+16135550103", {
      textRedacted: "bonjour, voici mon code [REDACTED]",
      redactions: ["otp"],
    });
    expect(out.outgoing[0]?.source).toBe("secret.otp_in_chat");
    expect(out.outgoing[0]?.text).toMatch(/J'ai masqué ce code/);
  });

  it("during a handoff: a hidden PIN still gets its secret reply; 'back to Dovo' whose handoff.ended cannot be written keeps the handoff (D-150)", async () => {
    const phone = "+16135550127";
    const since = Date.now() - 60_000;
    const userId = "019a0000-0000-7000-8000-0000000000e2";
    await runInDurableObject(stubFor(phone), async (_i: ConversationDO, ctx) => {
      await ctx.storage.put("state", {
        ...newState(),
        handoff: true,
        handoffSince: since,
        handoffUserId: userId,
      } satisfies ConversationState);
    });
    const secret = await send(phone, { textRedacted: "[REDACTED]", redactions: ["pin"] });
    expect(secret.path).toBe("secret");
    // The database is unreachable in these tests (vitest.config.ts): the event cannot be written,
    // so staff would never learn the handoff ended; it stays, and the customer can ask again.
    const back = await send(phone, { textRedacted: "back to Dovo" });
    expect(back.path).toBe("handoff_ended");
    expect(back.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
    const after = await runInDurableObject(stubFor(phone), async (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    expect(after).toMatchObject({ handoff: true, handoffSince: since, handoffUserId: userId });
  });

  it("a typed code with a yes is never an approval: the fixed secret reply, the summary still open (D-130)", async () => {
    const phone = "+16135550109";
    const { state } = withSummary(Date.now());
    await runInDurableObject(stubFor(phone), async (_i: ConversationDO, ctx) => {
      await ctx.storage.put("state", state);
    });
    const out = await send(phone, { textRedacted: "yes [REDACTED]", redactions: ["otp"] });
    expect(out).toMatchObject({ path: "secret", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["secret.otp_in_chat"]);
    const after = await runInDurableObject(stubFor(phone), async (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    expect(after?.pending?.summaryHash).toBe(state.pending?.summaryHash);
  });

  it("with the relay unreachable, the customer gets error.generic, never model text", async () => {
    const out = await send("+16135550104", { textRedacted: "hi, can you get me some rice?" });
    expect(out).toMatchObject({ path: "model_failed", modelCalls: 1 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
  });

  it("a redelivered message is handled once", async () => {
    const phone = "+16135550105";
    const event = received({}, { fromE164: phone, textRedacted: "fire in my kitchen" });
    const input = {
      phoneE164: phone,
      correlationId: event.correlationId,
      inbound: {
        providerMessageId: event.data.providerMessageId,
        type: "text" as const,
        textRedacted: "fire in my kitchen",
        redactions: [],
      },
    };
    expect((await stubFor(phone).receive(input)).path).toBe("emergency");
    expect(await stubFor(phone).receive(input)).toEqual({
      path: "duplicate",
      outgoing: [],
      modelCalls: 0,
    });
  });

  it("a chat yes to a summary goes straight to order-booking and never to the model", async () => {
    const phone = "+16135550106";
    const stub = stubFor(phone);
    const { state } = withSummary(Date.now() - 60_000);
    await runInDurableObject(stub, async (_instance: ConversationDO, ctx) => {
      await ctx.storage.put("state", state);
    });
    const out = await send(phone, { textRedacted: "yes" });
    // order-booking is not running in unit tests: no link can be made, so nothing is texted but
    // the generic error, and no model was asked.
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
    const after = await runInDurableObject(stub, (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    // The summary stays open: nothing was confirmed.
    expect(after?.pending?.summaryHash).toBe(state.pending?.summaryHash);
  });
});

describe("HELP / AIDE and the cancellation guard, no model", () => {
  it("a message that is only HELP or AIDE gets the help reply, in its language", async () => {
    const en = await send("+16135550111", { textRedacted: "HELP" });
    expect(en).toMatchObject({ path: "help", modelCalls: 0 });
    expect(en.outgoing.map((m) => m.source)).toEqual(["messaging.help"]);
    expect(en.outgoing[0]?.text).toContain("support@heydovo.com");
    const fr = await send("+16135550112", { textRedacted: "aide" });
    expect(fr.outgoing[0]?.text).toContain("Courriel");
    // Inside a sentence it is an ordinary message (the model, unreachable here).
    expect((await send("+16135550113", { textRedacted: "help me find rice" })).path).toBe(
      "model_failed",
    );
  });

  const offer = (shownAt: number) => ({
    ref: "D4821",
    refId: "0193a4b2-0000-7000-8000-0000000000d1",
    refundCents: 3447,
    paidCents: 3447,
    shownAt,
    seq: 1,
  });

  async function withOffer(phone: string, shownAt: number) {
    const stub = stubFor(phone);
    await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      await ctx.storage.put("state", { ...newState(), seq: 1, pendingCancel: offer(shownAt) });
    });
    return stub;
  }

  it("a full-refund cancellation: a confirming word goes to order-booking with no model", async () => {
    const stub = await withOffer("+16135550114", Date.now() - 60_000);
    const out = await send("+16135550114", { textRedacted: "yes cancel it" });
    // order-booking is not running here: the generic error, never a claim that it was cancelled.
    expect(out).toMatchObject({ path: "cancel_fast_path", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
    const after = await runInDurableObject(stub, (_i: ConversationDO, c) =>
      c.storage.get<ConversationState>("state"),
    );
    expect(after?.pendingCancel).toBeUndefined();
  });

  it("an offer over 30 minutes old, a wrong button or an unclear reply cancels nothing", async () => {
    await withOffer("+16135550115", Date.now() - 31 * 60_000);
    expect((await send("+16135550115", { textRedacted: "yes" })).path).toBe("model_failed");
    await withOffer("+16135550116", Date.now() - 60_000);
    expect(
      (await send("+16135550116", { type: "button", textRedacted: "", buttonId: "cancel:D9999" }))
        .path,
    ).not.toBe("cancel_fast_path");
    await withOffer("+16135550117", Date.now() - 60_000);
    expect((await send("+16135550117", { textRedacted: "yes but keep the rice" })).path).toBe(
      "model_failed",
    );
  });

  it("the offer answers only the very next message: after HELP or an update, a yes cancels nothing", async () => {
    await withOffer("+16135550118", Date.now() - 60_000);
    expect((await send("+16135550118", { textRedacted: "HELP" })).path).toBe("help");
    expect((await send("+16135550118", { textRedacted: "yes" })).path).not.toBe("cancel_fast_path");
    // A status update was sent after the offer (the sequence moved on).
    const stub = stubFor("+16135550119");
    await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      await ctx.storage.put("state", {
        ...newState(),
        seq: 2,
        pendingCancel: offer(Date.now() - 60_000),
      });
    });
    expect((await send("+16135550119", { textRedacted: "ok" })).path).not.toBe("cancel_fast_path");
  });
});

describe("the message.received consumer", () => {
  it("routes valid messages, acks invalid ones and BSUID senders without acting", async () => {
    const good = received({}, { textRedacted: "there's a fire" });
    const bsuid = received({}, { fromE164: undefined, fromBsuid: "CA.1234567890abcdef" });
    const broken = { type: "message.received", data: { textRedacted: "x" } };
    const batch = createMessageBatch("heydovo-local-agent-orchestrator", [
      { id: "1", timestamp: new Date(), attempts: 1, body: good },
      { id: "2", timestamp: new Date(), attempts: 1, body: bsuid },
      { id: "3", timestamp: new Date(), attempts: 1, body: broken },
    ]);
    const ctx = createExecutionContext();
    await worker.queue?.(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["1", "2", "3"]);
    expect(result.retryMessages).toEqual([]);
    const state = await runInDurableObject(stubFor(CUSTOMER), (_i: ConversationDO, c) =>
      c.storage.get<ConversationState>("state"),
    );
    expect(state?.recent).toContain(good.data.providerMessageId);
  });

  it("with the flag off, acks and sends nothing", async () => {
    const phone = "+16135550107";
    const off = { ...env, AGENT_ENABLED: "false" };
    const event = received({}, { fromE164: phone, textRedacted: "fire!" });
    const batch = createMessageBatch("heydovo-local-agent-orchestrator", [
      { id: "1", timestamp: new Date(), attempts: 1, body: event },
    ]);
    const ctx = createExecutionContext();
    await worker.queue?.(batch, off, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["1"]);
    const state = await runInDurableObject(stubFor(phone), (_i: ConversationDO, c) =>
      c.storage.get<ConversationState>("state"),
    );
    expect(state).toBeUndefined();
  });

  it("answers GET /health and nothing else", async () => {
    const health = await worker.fetch?.(
      new Request("https://x/health"),
      env,
      createExecutionContext(),
    );
    expect(health?.status).toBe(200);
    const other = await worker.fetch?.(new Request("https://x/"), env, createExecutionContext());
    expect(other?.status).toBe(404);
  });
});
