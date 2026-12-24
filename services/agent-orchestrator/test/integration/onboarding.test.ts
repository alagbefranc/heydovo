import { userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import type { ConversationDO, ReceiveResult } from "../../src/conversation";
import { hyperdriveConnect, postgresDb } from "../../src/db";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { customerTurn, staffTurn } from "../../src/prompt";
import { servicesFrom } from "../../src/services";
import { handleFor, newState } from "../../src/state";
import type { ConversationState } from "../../src/state";
import { runTool, showSummaryAgain } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import { silentLog } from "../helpers";
import type { Integration } from "./global-setup";

/**
 * Onboarding, secure links and the summary mark over the real bindings (D-126): user-service and
 * auth-security-service as their real Workers on a real Postgres, and order-booking for
 * markSummaryShown (test/integration/global-setup.ts). No model is called: every path here is code.
 */

const setup: Integration = inject("integration");
const skip = setup.skip;
const meta = () => ({ correlationId: uuidv7() });
const rows = async (sql: string, params: unknown[] = []) =>
  postgresDb(hyperdriveConnect(env.HYPERDRIVE)).transaction(async (tx) => tx.query(sql, params));

async function send(
  phone: string,
  text: string,
  redactions: string[] = [],
): Promise<ReceiveResult> {
  return env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone)).receive({
    phoneE164: phone,
    correlationId: uuidv7(),
    inbound: {
      providerMessageId: `msg-${uuidv7()}`,
      type: "text",
      textRedacted: text,
      redactions: redactions as never,
    },
  });
}

function toolContext(phone: string, state = newState()): ToolContext {
  const services = servicesFrom(env);
  return {
    state,
    services,
    now: Date.now(),
    correlationId: uuidv7(),
    keyBase: `ao-it-${uuidv7()}`,
    bookings: true,
    message: { from: "customer", seq: state.seq + 1, kind: "text", text: "x" },
    classify: () => Promise.resolve(undefined),
    profile: () =>
      services.user?.getByPhone({ phoneE164: phone }, meta()) ?? Promise.resolve(undefined),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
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

describe.skipIf(skip !== undefined)(
  `onboarding and links over real bindings (${skip ?? "real"})`,
  () => {
    if (setup.skip !== undefined) return;

    it("a new number: user-service creates its pending user, Dovo introduces itself, and the conversation knows the user (so user.closed erases it)", async () => {
      const phone = "+16135550171";
      const out = await send(phone, "hi, I need a plumber");
      expect(out).toMatchObject({ path: "onboarding", modelCalls: 0 });
      expect(out.outgoing.map((m) => m.source)).toEqual(["onboarding.welcome"]);
      const profile = await servicesFrom(env).user?.getByPhone({ phoneE164: phone }, meta());
      expect(profile?.verifiedAt).toBeUndefined();
      const doKey = env.CONVERSATIONS.idFromName(phone).toString();
      const [row] = await rows("select user_id from agent.conversations where do_key = $1", [
        doKey,
      ]);
      expect(row?.["user_id"]).toBe(profile?.userId);

      // A second message is not a new user: no second welcome.
      expect((await send(phone, "HELP")).path).toBe("help");

      const closed = buildEnvelope(
        userServiceEvents["user.closed"],
        {
          data: {
            userId: profile?.userId,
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
      expect(await deliver(closed)).toEqual(["ack"]);
      expect(await rows("select 1 from agent.conversations where do_key = $1", [doKey])).toEqual(
        [],
      );
      const left = await runInDurableObject(
        env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone)),
        async (_i: ConversationDO, ctx) => (await ctx.storage.list()).size,
      );
      expect(left).toBe(0);
    });

    it("save_onboarding_field saves the language and first name at user-service and moves the step on", async () => {
      const phone = "+16135550172";
      await send(phone, "bonjour");
      const ctx = toolContext(phone);
      const lang = await runTool(
        "save_onboarding_field",
        JSON.stringify({ field: "language", language: "fr", name: null, address: null }),
        ctx,
      );
      expect(lang.result).toEqual({ ok: true, status: "saved" });
      const name = await runTool(
        "save_onboarding_field",
        JSON.stringify({ field: "name", language: null, name: "Ama!", address: null }),
        { ...ctx, message: { from: "customer", seq: 2, kind: "text", text: "c'est Ama" } },
      );
      expect(name.result).toEqual({ ok: true, status: "saved" });
      const profile = await servicesFrom(env).user?.getByPhone({ phoneE164: phone }, meta());
      expect(profile).toMatchObject({
        language: "fr",
        firstName: "Ama",
        onboardingStep: "ADDRESS",
      });
    });

    it("send_setup_link: refused until a first name and an address are saved; then auth-security's setup link, texted by our code", async () => {
      const phone = "+16135550173";
      await send(phone, "hello");
      const early = toolContext(phone);
      expect((await runTool("send_setup_link", "{}", early)).result).toEqual({
        ok: false,
        error: "missing_steps",
      });
      expect(early.outgoing).toEqual([]);

      const ready = toolContext("+16135550176");
      const out = await runTool("send_setup_link", "{}", ready);
      expect(out).toMatchObject({ result: { ok: true, status: "link_sent" }, endTurn: true });
      expect(ready.outgoing.map((m) => m.source)).toEqual(["onboarding.setup_link"]);
      expect(ready.outgoing[0]?.text).toContain("https://heydovo.test/l/");
      // Sent under a key naming the link: a redelivered turn re-keys the link, and its new text
      // must not be dropped by the gateway as a repeat of the first.
      expect(ready.outgoing[0]?.sendKey).toMatch(/^.+:setup:[0-9a-f]{16}$/);
      // Once per turn: a second call in the same turn would re-key the link just texted.
      expect((await runTool("send_setup_link", "{}", ready)).result).toEqual({
        ok: true,
        status: "link_sent",
      });
      expect(ready.outgoing).toHaveLength(1);
      // The model is told only that it was sent, never the link.
      expect(JSON.stringify(out.result)).not.toContain("heydovo.test");
      const profile = await servicesFrom(env).user?.getByPhone(
        { phoneE164: "+16135550176" },
        meta(),
      );
      expect(profile?.onboardingStep).toBe("SETUP_LINK_SENT");
    });

    it("a name the person did not write is never saved (D-129)", async () => {
      const phone = "+16135550177";
      await send(phone, "hello");
      const ctx = toolContext(phone);
      const out = await runTool(
        "save_onboarding_field",
        JSON.stringify({ field: "name", language: null, name: "Sure", address: null }),
        { ...ctx, message: { from: "customer", seq: 1, kind: "text", text: "go ahead" } },
      );
      expect(out.result).toEqual({ ok: false, error: "invalid_name" });
    });

    it("a PIN typed by someone who never set one gets the setup link, not pin_reset (D-130 item 1)", async () => {
      const phone = "+16135550174";
      await send(phone, "hello");
      const out = await send(phone, "my pin is [REDACTED]", ["pin"]);
      expect(out).toMatchObject({ path: "secret", modelCalls: 0 });
      expect(out.outgoing.map((m) => m.source)).toEqual(["secret.reminder"]);
      expect(out.outgoing[0]?.text).toContain("https://heydovo.test/l/");
    });

    it("the summary sent again is marked shown at order-booking (D-131); a changed one is dropped", async () => {
      const state = newState();
      state.seq = 3;
      state.pending = {
        refType: "order",
        draft: handleFor(state, "draft", setup.seed.draftId),
        ref: "P4822",
        summaryHash: setup.seed.draftHash,
        shownAt: Date.now() - 60_000,
        seq: 3,
        summaryText: "Real Store: Garri (white) x1. Total $15.49. Want me to place the order?",
        totalCents: 1549,
        needsName: true,
      };
      const ctx = toolContext("+16135550175", state);
      const out = await showSummaryAgain(ctx);
      expect(out).toMatchObject({
        result: { ok: true, status: "summary_sent_again" },
        endTurn: true,
      });
      expect(ctx.outgoing.map((m) => m.source)).toEqual(["summary.product"]);
      expect(state.pending.needsName).toBeUndefined();
      expect(state.pending.seq).toBe(5);

      const stale = newState();
      stale.pending = {
        ...state.pending,
        draft: handleFor(stale, "draft", setup.seed.draftId),
        summaryHash: "c".repeat(64),
      };
      const ctx2 = toolContext("+16135550175", stale);
      expect((await showSummaryAgain(ctx2)).result).toEqual({
        ok: false,
        error: "summary_expired",
      });
      expect(stale.pending).toBeUndefined();
    });

    it("a handoff the customer ends (D-150): silent until 'back to Dovo', then handoff.ended and Dovo's fixed reply, no model", async () => {
      const phone = "+16135550179";
      await send(phone, "hi");
      const userId = (await servicesFrom(env).user?.getByPhone({ phoneE164: phone }, meta()))
        ?.userId;
      if (userId === undefined) throw new Error("user-service made no pending user");
      const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
      await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
        const state = (await ctx.storage.get<ConversationState>("state")) ?? newState();
        await ctx.storage.put("state", {
          ...state,
          handoff: true,
          handoffSince: Date.now(),
          handoffUserId: userId,
        } satisfies ConversationState);
      });

      for (const text of ["Dovo is useless", "don't talk to dovo"]) {
        expect(await send(phone, text), text).toMatchObject({
          path: "handoff_active",
          outgoing: [],
          modelCalls: 0,
        });
      }
      const back = await send(phone, "Back to Dovo, please!");
      expect(back).toMatchObject({ path: "handoff_ended", modelCalls: 0 });
      expect(back.outgoing.map((m) => m.source)).toEqual(["handoff.ended"]);
      const state = await runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
        ctx.storage.get<ConversationState>("state"),
      );
      expect(state?.handoff).toBe(false);
      expect(state?.handoffUserId).toBeUndefined();
      // What was written to the person stays, in order, marked as background for Dovo (D-246).
      expect(state?.history).toEqual([
        customerTurn("hi"),
        staffTurn("Dovo is useless"),
        staffTurn("don't talk to dovo"),
      ]);
      // The turn's log and its handoff.ended were written in one transaction (src/conversation.ts).
      const logged = await rows(
        `select l.path from agent.agent_logs l join agent.conversations c on c.id = l.conversation_id
          where c.do_key = $1 order by l.at`,
        [stub.id.toString()],
      );
      expect(logged.map((r) => r["path"])).toEqual([
        "onboarding",
        "handoff_active",
        "handoff_active",
        "handoff_ended",
      ]);
    });
  },
);
