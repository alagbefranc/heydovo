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
    // order-booking is not bound (phase 1): no link can be made, so nothing is texted but the
    // generic error, and no model was asked.
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
    const after = await runInDurableObject(stub, (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    // The summary stays open: nothing was confirmed.
    expect(after?.pending?.summaryHash).toBe(state.pending?.summaryHash);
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
