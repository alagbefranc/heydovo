import { orderBookingEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fromTemplate } from "../src/messages";
import type { ConversationDO, ReceiveResult } from "../src/conversation";
import { uuidv7 } from "../src/lib/ids";
import {
  answered,
  ANSWERS_PER_DAY,
  ANSWERS_PER_HOUR,
  DAY_MS,
  EMERGENCIES_PER_DAY,
  EMERGENCY_EVERY_MS,
  ERROR_TEXT_EVERY_MS,
  firstInWindow,
  HOUR_MS,
  isDue,
  noReplies,
  pastLimit,
  safetyDue,
  YES_ROOM,
} from "../src/limits";
import type { Replies } from "../src/limits";
import { servicesFrom } from "../src/services";
import type { Relay } from "../src/services";
import { newState } from "../src/state";
import type { ConversationState } from "../src/state";
import { runTurn } from "../src/turn";
import type { TurnDeps } from "../src/turn";
import { parseUpdate } from "../src/updates";
import { CUSTOMER, received, silentLog, withSummary } from "./helpers";

/**
 * A robot on the other side (an auto-reply, a loop): how often one number is answered
 * (src/limits.ts). The rules as functions, one turn (`runTurn`), then the ConversationDO with the
 * queue, the relay, user-service and order-booking replaced, as in the other DO tests.
 */

const T0 = Date.parse("2026-12-20T15:00:00Z");

/** `n` answers, the last `lastAgoMs` before `now`, one second apart. */
function answers(n: number, now: number, lastAgoMs = 1_000): Replies {
  const out = noReplies();
  for (let i = 0; i < n; i++) {
    out.answers.push({ id: `ao-old-${String(i)}`, at: now - lastAgoMs - (n - 1 - i) * 1_000 });
  }
  return out;
}

describe("the rules (src/limits.ts)", () => {
  it("the numbers: 30 an hour and 100 a day (the owner, 2026-12-24), 10 more for a yes, the error text once an hour, the safety text once in 5 minutes", () => {
    expect([ANSWERS_PER_HOUR, ANSWERS_PER_DAY, YES_ROOM]).toEqual([30, 100, 10]);
    expect([ERROR_TEXT_EVERY_MS, EMERGENCY_EVERY_MS]).toEqual([3_600_000, 300_000]);
  });

  it("30 answers in the last hour: the next turn is past the limit; an hour after the first it is not", () => {
    expect(pastLimit(answers(29, T0), "ao-new", T0, false)).toBeUndefined();
    const full = answers(30, T0);
    expect(pastLimit(full, "ao-new", T0, false)).toBe("hour");
    const first = full.answers[0]?.at ?? 0;
    expect(pastLimit(full, "ao-new", first + HOUR_MS - 1, false)).toBe("hour");
    expect(pastLimit(full, "ao-new", first + HOUR_MS, false)).toBeUndefined();
  });

  it("100 answers in the last 24 hours: past the day's limit even with a quiet last hour", () => {
    expect(pastLimit(answers(99, T0, 2 * HOUR_MS), "ao-new", T0, false)).toBeUndefined();
    const full = answers(100, T0, 2 * HOUR_MS);
    expect(pastLimit(full, "ao-new", T0, false)).toBe("day");
    const first = full.answers[0]?.at ?? 0;
    expect(pastLimit(full, "ao-new", first + 24 * HOUR_MS - 1, false)).toBe("day");
    expect(pastLimit(full, "ao-new", first + DAY_MS, false)).toBeUndefined();
  });

  it("an explicit yes has 10 more, never without end", () => {
    expect(pastLimit(answers(39, T0), "ao-new", T0, true)).toBeUndefined();
    expect(pastLimit(answers(40, T0), "ao-new", T0, true)).toBe("hour");
    expect(pastLimit(answers(109, T0, 2 * HOUR_MS), "ao-new", T0, true)).toBeUndefined();
    expect(pastLimit(answers(110, T0, 2 * HOUR_MS), "ao-new", T0, true)).toBe("day");
  });

  it("a turn run again is neither past the limit nor counted twice", () => {
    const full = answers(30, T0);
    expect(pastLimit(full, "ao-old-3", T0, false)).toBeUndefined();
    expect(answered(full, "ao-old-3", T0).answers).toEqual(full.answers);
    expect(answered(full, "ao-new", T0).answers).toHaveLength(31);
  });

  it("answers over 24 hours old are not kept", () => {
    const out = answered(answers(100, T0), "ao-new", T0 + DAY_MS);
    expect(out.answers).toEqual([{ id: "ao-new", at: T0 + DAY_MS }]);
  });

  it("a text with its own limit is due once in its time, and again for the same turn run again", () => {
    const mark = { id: "ao-a", at: T0 };
    expect(isDue(undefined, "ao-b", T0, HOUR_MS)).toBe(true);
    expect(isDue(mark, "ao-b", T0 + HOUR_MS - 1, HOUR_MS)).toBe(false);
    expect(isDue(mark, "ao-b", T0 + HOUR_MS, HOUR_MS)).toBe(true);
    expect(isDue(mark, "ao-a", T0 + 1, HOUR_MS)).toBe(true);
  });

  it("the safety text: 5 minutes apart and 10 in 24 hours, and again for the same turn run again", () => {
    expect(EMERGENCIES_PER_DAY).toBe(10);
    const sent = (n: number, lastAgo: number): Replies => ({
      ...noReplies(),
      emergencies: Array.from({ length: n }, (_, i) => ({
        id: `ao-em-${String(i)}`,
        at: T0 - lastAgo - (n - 1 - i) * HOUR_MS,
      })),
    });
    expect(safetyDue(noReplies(), "ao-new", T0)).toBe(true);
    expect(safetyDue(sent(1, EMERGENCY_EVERY_MS - 1), "ao-new", T0)).toBe(false);
    expect(safetyDue(sent(9, EMERGENCY_EVERY_MS), "ao-new", T0)).toBe(true);
    const full = sent(10, HOUR_MS);
    expect(safetyDue(full, "ao-new", T0)).toBe(false);
    expect(safetyDue(full, "ao-em-3", T0)).toBe(true);
    // The first of the ten, 10 hours old, leaves the 24 hours.
    expect(safetyDue(full, "ao-new", T0 + 14 * HOUR_MS - 1)).toBe(false);
    expect(safetyDue(full, "ao-new", T0 + 14 * HOUR_MS)).toBe(true);
  });

  it("the limit is reported once per window", () => {
    expect(firstInWindow(noReplies(), "hour", T0)).toBe(true);
    const told: Replies = { ...noReplies(), told: { hour: T0 } };
    expect(firstInWindow(told, "hour", T0 + HOUR_MS - 1)).toBe(false);
    expect(firstInWindow(told, "hour", T0 + HOUR_MS)).toBe(true);
    expect(firstInWindow(told, "day", T0 + 1)).toBe(true);
    expect(firstInWindow({ ...noReplies(), told: { day: T0 } }, "day", T0 + DAY_MS - 1)).toBe(
      false,
    );
  });
});

const ok = (over: { content?: string | null; tools?: { name: string; args: string }[] } = {}) => ({
  kind: "ok" as const,
  content: over.content === undefined ? "Hello!" : over.content,
  toolCalls: over.tools?.map((t, i) => ({
    id: `c${String(i)}`,
    type: "function" as const,
    function: { name: t.name, arguments: t.args },
  })),
  model: "test",
  usage: { promptTokens: 1, completionTokens: 1 },
});

function turn(
  state: ConversationState,
  text: string,
  over: { replies?: Replies; relay?: Relay; services?: unknown; redactions?: ["pin"] } = {},
) {
  const deps: TurnDeps = {
    relay:
      over.relay ??
      (() => {
        throw new Error("no model call past the limit");
      }),
    services: (over.services ??
      new Proxy(
        {},
        {
          get: () => {
            throw new Error("no other service is asked past the limit");
          },
        },
      )) as TurnDeps["services"],
    phoneE164: CUSTOMER,
    ourNumber: CUSTOMER,
    now: () => T0,
    log: silentLog,
    correlationId: uuidv7(),
    keyBase: "ao-unit",
    bookings: true,
    replies: over.replies ?? noReplies(),
  };
  return runTurn(
    state,
    {
      providerMessageId: `msg-${uuidv7()}`,
      type: "text",
      textRedacted: text,
      redactions: over.redactions ?? [],
    },
    deps,
  );
}

describe("one turn past the limit", () => {
  it("is silent before any other service or the model is asked, whatever it says", async () => {
    for (const [text, redactions] of [
      ["hello, I am away", undefined],
      ["my pin is [REDACTED]", ["pin"]],
    ] as [string, ["pin"] | undefined][]) {
      const state = newState();
      const out = await turn(state, text, {
        replies: answers(30, T0),
        ...(redactions === undefined ? {} : { redactions }),
      });
      expect(out, text).toMatchObject({
        path: "reply_limit",
        limit: "hour",
        outgoing: [],
        modelCalls: 0,
      });
    }
    const day = await turn(newState(), "hello", { replies: answers(100, T0, 2 * HOUR_MS) });
    expect(day).toMatchObject({ path: "reply_limit", limit: "day", outgoing: [] });
  });

  it("the safety text still goes; the same emergency within 5 minutes is an ordinary message", async () => {
    const full = answers(110, T0);
    const first = await turn(newState(), "I smell gas in my kitchen", { replies: full });
    expect(first.path).toBe("emergency");
    expect(first.outgoing.map((m) => m.source)).toEqual(["emergency.safety_first"]);

    const sentAt = (ago: number): Replies => ({
      ...full,
      emergencies: [{ id: "ao-first", at: T0 - ago }],
    });
    const soon = await turn(newState(), "I smell gas in my kitchen", {
      replies: sentAt(EMERGENCY_EVERY_MS - 1),
    });
    expect(soon).toMatchObject({ path: "reply_limit", outgoing: [] });
    const later = await turn(newState(), "I smell gas in my kitchen", {
      replies: sentAt(EMERGENCY_EVERY_MS),
    });
    expect(later.path).toBe("emergency");

    // Under the limit the model answers it, with what the customer needs now (prompt rule 8).
    let asked = 0;
    const answer = await turn(newState(), "I smell gas, I am outside now", {
      replies: { ...noReplies(), emergencies: [{ id: "ao-first", at: T0 - 60_000 }] },
      services: servicesFrom({}),
      relay: () => {
        asked += 1;
        return Promise.resolve(ok());
      },
    });
    expect(answer.path).toBe("model");
    expect(asked).toBe(1);
  });

  it("past the limit any word of danger gets the safety text, since nobody reads the rest", async () => {
    const full = answers(110, T0);
    for (const [text, locale] of [
      ["there's a fire", "en"],
      ["y'a le feu chez nous", "fr"],
    ] as const) {
      const { state } = withSummary(T0 - 60_000);
      state.locale = locale;
      const out = await turn(state, text, { replies: full });
      expect(out, text).toMatchObject({ path: "emergency", modelCalls: 0 });
      expect(out.outgoing).toEqual([
        fromTemplate("emergency.safety_first", locale, { hazard: "fire" }),
      ]);
      // Nobody read the message: as any other here, it withdraws the summary it may be about.
      expect(state.pending, text).toBeUndefined();
    }
    // Its own limits hold here too: once in 5 minutes.
    const again = await turn(newState(), "there's a fire", {
      replies: { ...full, emergencies: [{ id: "ao-first", at: T0 - EMERGENCY_EVERY_MS + 1 }] },
    });
    expect(again).toMatchObject({ path: "reply_limit", outgoing: [] });
  });

  it("under the limit the model reads it: an order for a fire pit or firewood is no emergency", async () => {
    for (const text of ["my car is burning oil", "there's a fire pit to clean"]) {
      const out = await turn(newState(), text, {
        services: servicesFrom({}),
        relay: () => Promise.resolve(ok()),
      });
      expect(out.path, text).toBe("model");
    }
  });

  it("HELP and AIDE are answered once a day past the limit, asking nobody; then silence", async () => {
    for (const [word, locale] of [
      ["HELP", "en"],
      ["Aide.", "fr"],
    ] as const) {
      const state = newState();
      const out = await turn(state, word, { replies: answers(110, T0) });
      expect(out, word).toMatchObject({ path: "help", helpPastLimit: true, modelCalls: 0 });
      expect(out.outgoing.map((m) => m.source)).toEqual(["messaging.help"]);
      expect(state.locale).toBe(locale);
    }
    const helped = (ago: number): Replies => ({
      ...answers(110, T0),
      help: { id: "ao-first", at: T0 - ago },
    });
    const again = await turn(newState(), "HELP", { replies: helped(DAY_MS - 1) });
    expect(again).toMatchObject({ path: "reply_limit", outgoing: [] });
    expect((await turn(newState(), "HELP", { replies: helped(DAY_MS) })).path).toBe("help");
    // Under the limit it is an answer like any other.
    const plain = await turn(newState(), "HELP", { replies: helped(1) });
    expect(plain.path).toBe("reply_limit");
    const under = await turn(newState(), "HELP", {
      replies: { ...noReplies(), help: { id: "ao-first", at: T0 - 1 } },
    });
    expect(under.path).toBe("help");
    expect(under.helpPastLimit).toBeUndefined();
  });

  it("a plain yes to a waiting summary is handled: order-booking is asked once and its link goes", async () => {
    const { state } = withSummary(T0 - 60_000);
    const asked: unknown[] = [];
    const orders = {
      requestConfirmation: (input: unknown) => {
        asked.push(input);
        return Promise.resolve({
          pinLinkUrl: "https://heydovo.com/l/pin-token-one",
          expiresAt: new Date(T0 + 15 * 60_000).toISOString(),
        });
      },
    };
    const services = { ...servicesFrom({}), orders };
    const out = await turn(state, "Yes", { replies: answers(30, T0), services });
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0, approved: true });
    expect(out.outgoing.map((m) => m.source)).toEqual(["confirm.pin_link"]);
    expect(asked).toHaveLength(1);
    expect(state.pending).toBeUndefined();
  });

  it("past the yes's own room, or with no summary waiting, a yes is silent and the summary stays", async () => {
    const { state } = withSummary(T0 - 60_000);
    const out = await turn(state, "Yes", { replies: answers(40, T0) });
    expect(out).toMatchObject({ path: "reply_limit", outgoing: [] });
    expect(state.pending).toBeDefined();
    const none = await turn(newState(), "Yes", { replies: answers(30, T0) });
    expect(none.path).toBe("reply_limit");
    const { state: old } = withSummary(T0 - 31 * 60_000);
    expect((await turn(old, "Yes", { replies: answers(30, T0) })).path).toBe("reply_limit");
  });

  it("a change or a no that nobody answers withdraws the summary: a later yes approves nothing", async () => {
    for (const text of [
      "make it 2, not 3",
      "no, cancel that",
      "sounds alright to me I guess",
      "my pin is [REDACTED]",
    ]) {
      const { state } = withSummary(T0 - 60_000);
      const out = await turn(state, text, { replies: answers(30, T0) });
      expect(out, text).toMatchObject({ path: "reply_limit", modelCalls: 0, outgoing: [] });
      expect(state.pending, text).toBeUndefined();
      // Neither past the limit nor under it: with no summary waiting, "ok" is not an approval.
      const yes = await turn(state, "ok", { replies: answers(30, T0) });
      expect(yes, text).toMatchObject({ path: "reply_limit", outgoing: [] });
      expect(yes.approved, text).toBeUndefined();
    }
  });

  it("a yes to a shown full refund is handled too: the cancellation goes and is told", async () => {
    const state = newState();
    state.seq = 1;
    const cancelOffer = {
      ref: "D4821",
      refId: uuidv7(),
      refundCents: 3447,
      paidCents: 3447,
      shownAt: T0 - 60_000,
      seq: 1,
    };
    state.pendingCancel = cancelOffer;
    const orders = {
      cancel: () => Promise.resolve({ cancelled: true, refundCents: 3447, keptCents: 0 }),
    };
    const services = { ...servicesFrom({}), orders };
    const out = await turn(state, "yes cancel it", { replies: answers(30, T0), services });
    expect(out).toMatchObject({ path: "cancel_fast_path", approved: true });
    expect(out.outgoing.map((m) => m.source)).toEqual(["order.cancelled"]);
    // "yes but keep the rice" is not that yes.
    const other = newState();
    other.seq = 1;
    other.pendingCancel = cancelOffer;
    const unclear = await turn(other, "yes but keep the rice", { replies: answers(30, T0) });
    expect(unclear.path).toBe("reply_limit");
  });
});

describe("the consent classifier shares the turn's 4 model calls", () => {
  it("fails closed at the limit: no verdict, so nothing is approved, and no call over 4", async () => {
    const { state, draft } = withSummary(T0 - 60_000);
    const confirmed: unknown[] = [];
    const orders = {
      requestConfirmation: (input: unknown) => {
        confirmed.push(input);
        return Promise.reject(new Error("must not be asked"));
      },
    };
    const args = JSON.stringify({ draftId: draft, summaryHash: "x" });
    const kinds: string[] = [];
    const out = await turn(state, "hmm I suppose that one could work", {
      services: { ...servicesFrom({}), orders },
      relay: (request) => {
        const classifier = request.tools === undefined;
        kinds.push(classifier ? "classifier" : "model");
        // Unsure until the fourth call is spent; sure of an approval from then on.
        if (classifier) {
          return Promise.resolve(
            ok({
              content: JSON.stringify({
                verdict: kinds.length > 4 ? "approve" : "unclear",
                confidence: 0.99,
              }),
            }),
          );
        }
        return Promise.resolve(
          ok({
            content: null,
            tools: Array.from({ length: 5 }, () => ({ name: "confirm_order", args })),
          }),
        );
      },
    });
    expect(kinds).toEqual(["model", "classifier", "classifier", "classifier"]);
    expect(out.modelCalls).toBe(4);
    expect(confirmed).toEqual([]);
    expect(state.pending).toBeDefined();
  });
});

describe("the ConversationDO", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  interface Wired {
    /** `message.send` texts that left. */
    sent: string[];
    relayCalls: () => number;
    receive: (text: string, id?: string) => Promise<ReceiveResult>;
    /** Lines logged as errors about the limit. */
    limitErrors: () => Record<string, unknown>[];
    stored: () => Promise<Replies | undefined>;
    stub: DurableObjectStub<ConversationDO>;
  }

  /** `answer`: the model works; otherwise the relay refuses every call (a budget). */
  async function wire(
    phone: string,
    over: {
      answer?: boolean;
      replies?: Replies;
      state?: ConversationState;
      failSends?: number;
      failPuts?: Record<string, number>;
      orders?: Record<string, unknown>;
      /** Who user-service says holds the number. */
      holder?: string;
    } = {},
  ): Promise<Wired> {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    const sent: string[] = [];
    let relayCalls = 0;
    let failSends = over.failSends ?? 0;
    const failPuts = { ...over.failPuts };
    await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
      if (over.replies !== undefined) await ctx.storage.put("replies", over.replies);
      if (over.state !== undefined) await ctx.storage.put("state", over.state);
      const put = ctx.storage.put.bind(ctx.storage) as (k: string, v: unknown) => Promise<void>;
      Object.defineProperty(ctx.storage, "put", {
        configurable: true,
        value: (key: string, value: unknown) => {
          const left = failPuts[key] ?? 0;
          if (left > 0) {
            failPuts[key] = left - 1;
            return Promise.reject(new Error("storage down"));
          }
          return put(key, value);
        },
      });
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        MESSAGING_GATEWAY: {
          relayModel: () => {
            relayCalls += 1;
            return Promise.resolve(
              over.answer === true
                ? {
                    status: "ok",
                    model: "moonshotai/Kimi-K3",
                    message: { content: "Hello! What do you need?" },
                    usage: { promptTokens: 1, completionTokens: 1 },
                  }
                : { status: "refused", reason: "number_budget" },
            );
          },
        },
        ...(over.orders === undefined ? {} : { ORDER_BOOKING: over.orders }),
        ...(over.holder === undefined
          ? {}
          : {
              USER_SERVICE: {
                getByPhone: () =>
                  Promise.resolve({
                    userId: over.holder,
                    language: "en",
                    status: "active",
                    onboardingStep: "ACTIVE",
                    verifiedAt: new Date(T0 - DAY_MS).toISOString(),
                    frozen: false,
                  }),
              },
            }),
        TO_MESSAGING_GATEWAY: {
          send: (m: { data: { text: string } }) => {
            if (failSends > 0) {
              failSends -= 1;
              return Promise.reject(new Error("queue down"));
            }
            sent.push(m.data.text);
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const receive = (text: string, id = `msg-${uuidv7()}`) => {
      const event = received({}, { fromE164: phone, textRedacted: text, providerMessageId: id });
      return runInDurableObject(stub, (instance: ConversationDO) =>
        instance.receive({
          phoneE164: phone,
          correlationId: event.correlationId,
          inbound: { providerMessageId: id, type: "text", textRedacted: text, redactions: [] },
        }),
      );
    };
    return {
      sent,
      relayCalls: () => relayCalls,
      receive,
      limitErrors: () =>
        lines
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((l) => l["level"] === "error" && l["message"] === "reply_limit"),
      stored: () =>
        runInDurableObject(stub, (_i: ConversationDO, ctx) => ctx.storage.get<Replies>("replies")),
      stub,
    };
  }

  const ERROR_TEXT = /something went wrong|try again/i;

  it("the fixed error text goes once an hour; the turns between are silent and still recorded", async () => {
    const phone = "+16135550301";
    const w = await wire(phone);
    const first = await w.receive("I am out of the office");
    expect(first).toMatchObject({ path: "fixed_reply" });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatch(ERROR_TEXT);

    vi.setSystemTime(T0 + 30 * 60_000);
    const id = `msg-${uuidv7()}`;
    expect(await w.receive("I am out of the office", id)).toMatchObject({
      path: "fixed_reply",
      outgoing: [],
    });
    expect((await w.receive("I am out of the office", id)).path).toBe("duplicate");
    expect(w.sent).toHaveLength(1);
    // A silent turn is not an answer.
    expect((await w.stored())?.answers).toHaveLength(1);

    vi.setSystemTime(T0 + 60 * 60_000);
    await w.receive("I am out of the office");
    expect(w.sent).toHaveLength(2);
  });

  it("a loop is answered 30 times in an hour, then nothing: no model call, one error log with no number or text", async () => {
    const phone = "+16135550302";
    const w = await wire(phone, { answer: true });
    for (let i = 0; i < 45; i++) {
      vi.setSystemTime(T0 + i * 10_000);
      await w.receive(`Thank you for your message ${String(i)}`);
    }
    expect(w.sent).toHaveLength(30);
    expect(w.relayCalls()).toBe(30);
    expect(w.limitErrors()).toHaveLength(1);
    const line = JSON.stringify(w.limitErrors()[0]);
    expect(w.limitErrors()[0]).toMatchObject({ window: "hour" });
    expect(line).not.toContain("613555");
    expect(line).not.toContain("Thank you");

    // The first answers leave the hour: answered again, and past the limit again it is one more log.
    for (let i = 0; i < 45; i++) {
      vi.setSystemTime(T0 + 65 * 60_000 + i * 10_000);
      await w.receive(`Thank you for your message ${String(i)}`);
    }
    expect(w.sent).toHaveLength(60);
    expect(w.limitErrors()).toHaveLength(2);
  });

  it("the 100th answer in 24 hours is the last, however slowly they come: then silence, one error log for the day", async () => {
    const phone = "+16135550303";
    const now = T0;
    const w = await wire(phone, { answer: true, replies: answers(99, now, 2 * HOUR_MS) });
    await w.receive("away");
    expect(w.sent).toHaveLength(1);
    for (let i = 1; i <= 5; i++) {
      vi.setSystemTime(now + i * 2 * HOUR_MS);
      await w.receive("away");
    }
    expect(w.sent).toHaveLength(1);
    expect(w.relayCalls()).toBe(1);
    expect(w.limitErrors().map((l) => l["window"])).toEqual(["day"]);
  });

  it("a turn run again after a failed send counts once", async () => {
    const w = await wire("+16135550304", { answer: true, failSends: 1 });
    const id = `msg-${uuidv7()}`;
    await expect(w.receive("hello", id)).rejects.toThrow("queue down");
    expect((await w.stored())?.answers).toHaveLength(1);
    vi.setSystemTime(T0 + 10_000);
    await w.receive("hello", id);
    expect(w.sent).toHaveLength(1);
    expect((await w.stored())?.answers).toHaveLength(1);
    expect((await w.receive("hello", id)).path).toBe("duplicate");
    expect((await w.stored())?.answers).toHaveLength(1);
  });

  it("a turn run again after a failed state write counts once, and the last allowed turn may run again", async () => {
    const w = await wire("+16135550305", {
      answer: true,
      replies: answers(29, T0),
      failPuts: { state: 1 },
    });
    const id = `msg-${uuidv7()}`;
    await expect(w.receive("hello", id)).rejects.toThrow("storage down");
    expect((await w.stored())?.answers).toHaveLength(30);
    // The run again is the 30th answer itself, not a 31st.
    expect((await w.receive("hello", id)).path).toBe("model");
    expect((await w.stored())?.answers).toHaveLength(30);
    expect((await w.receive("and now?")).path).toBe("reply_limit");
  });

  it("the error text of a turn run again after a failed send still goes", async () => {
    const w = await wire("+16135550306", { failSends: 1 });
    const id = `msg-${uuidv7()}`;
    await expect(w.receive("hello", id)).rejects.toThrow("queue down");
    await w.receive("hello", id);
    expect(w.sent).toHaveLength(1);
    await w.receive("hello again");
    expect(w.sent).toHaveLength(1);
  });

  it("an answer that cannot be written down is not sent: a storage failure never opens the limit", async () => {
    const w = await wire("+16135550307", { answer: true, failPuts: { replies: 1 } });
    const id = `msg-${uuidv7()}`;
    await expect(w.receive("hello", id)).rejects.toThrow("storage down");
    expect(w.sent).toEqual([]);
    await w.receive("hello", id);
    expect(w.sent).toHaveLength(1);
  });

  it("the safety text goes past the limit and without its mark, at most once in 5 minutes", async () => {
    const w = await wire("+16135550308", {
      replies: answers(30, T0),
      failPuts: { replies: 1 },
    });
    await w.receive("there's a fire in my kitchen");
    expect(w.sent).toHaveLength(1);
    // The mark was not stored: the next one goes too, and is marked.
    await w.receive("there's a fire in my kitchen");
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toMatch(/911/);
    await w.receive("there's a fire in my kitchen");
    expect(w.sent).toHaveLength(2);
    // Not one of the counted answers.
    expect((await w.stored())?.answers).toHaveLength(30);
    vi.setSystemTime(T0 + 5 * 60_000);
    await w.receive("there's a fire in my kitchen");
    expect(w.sent).toHaveLength(3);
  });

  it("a robot that goes on sending an emergency gets the safety text 10 times a day and 100 answers, then silence", async () => {
    // Late in its day: 8 safety texts and 97 answers are behind it, so 20 messages show the end of
    // both (a whole day of them ran for most of the test's time limit on a busy machine).
    const w = await wire("+16135550318", {
      answer: true,
      replies: {
        ...noReplies(),
        // Five minutes apart, as the hour's limit lets them go.
        answers: Array.from({ length: 97 }, (_, i) => ({
          id: `ao-old-${String(i)}`,
          at: T0 - (97 - i) * 5 * 60_000,
        })),
        emergencies: Array.from({ length: 8 }, (_, i) => ({
          id: `ao-em-${String(i)}`,
          at: T0 - (8 - i) * HOUR_MS,
        })),
      },
    });
    const kinds: string[] = [];
    for (let i = 0; i < 20; i++) {
      vi.setSystemTime(T0 + i * 6 * 60_000);
      const before = w.sent.length;
      await w.receive("Automatic reply: there is a fire in the kitchen");
      const text = w.sent[before];
      kinds.push(text === undefined ? "silence" : text.includes("911") ? "safety" : "answer");
    }
    expect(kinds).toEqual([
      ...Array<string>(2).fill("safety"),
      ...Array<string>(3).fill("answer"),
      ...Array<string>(15).fill("silence"),
    ]);
    expect(w.sent).toHaveLength(5);
    expect((await w.stored())?.emergencies).toHaveLength(10);
    expect((await w.stored())?.answers).toHaveLength(100);
  });

  it("a robot that sends our safety text back does not set it off again", async () => {
    const w = await wire("+16135550319", { answer: true });
    await w.receive("I smell gas in my kitchen");
    expect(w.sent).toHaveLength(1);
    const ours = w.sent[0] ?? "";
    vi.setSystemTime(T0 + HOUR_MS);
    await w.receive(`You wrote: ${ours}`);
    expect(w.sent.filter((t) => t === ours)).toHaveLength(1);
    expect((await w.stored())?.emergencies).toHaveLength(1);
  });

  it("HELP past the limit goes once a day, and is not one of the counted answers", async () => {
    const w = await wire("+16135550320", { replies: answers(30, T0) });
    await w.receive("HELP");
    await w.receive("HELP");
    expect(w.sent).toHaveLength(1);
    expect((await w.stored())?.answers).toHaveLength(30);
    expect((await w.stored())?.help).toBeDefined();
  });

  it("a yes that fails is always told, even when the error text already went this hour", async () => {
    const { state } = withSummary(T0 - 60_000);
    const w = await wire("+16135550309", {
      state,
      replies: { ...answers(30, T0), errorText: { id: "ao-old-29", at: T0 - 60_000 } },
      orders: { requestConfirmation: () => Promise.reject(new Error("order-booking down")) },
    });
    const out = await w.receive("yes");
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0 });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatch(ERROR_TEXT);
    // The next message that is not a yes is past the limit.
    expect((await w.receive("hello?")).path).toBe("reply_limit");
    expect(w.sent).toHaveLength(1);
  });

  it("a conversation stored before this has no counts and is answered", async () => {
    const phone = "+16135550310";
    const old = { ...newState(), seq: 7, recent: ["msg-old"] };
    const w = await wire(phone, { answer: true, state: old });
    expect(await w.stored()).toBeUndefined();
    expect((await w.receive("hello")).path).toBe("model");
    expect((await w.stored())?.answers).toHaveLength(1);
  });

  it("a new person on the number starts a fresh conversation, not a fresh count", async () => {
    const before = "0193a4b2-0000-7000-8000-0000000000a1";
    const w = await wire("+16135550312", {
      answer: true,
      holder: "0193a4b2-0000-7000-8000-0000000000b2",
      state: { ...newState(), userId: before, history: [{ role: "user", content: "mine" }] },
      replies: answers(29, T0),
    });
    expect((await w.receive("hello")).path).toBe("model");
    const state = await runInDurableObject(w.stub, (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    expect(JSON.stringify(state)).not.toContain("mine");
    expect((await w.receive("hello?")).path).toBe("reply_limit");
  });

  it("an order update still goes past the limit, and is not counted", async () => {
    const owner = "0193a4b2-0000-7000-8000-0000000000a1";
    const order = "0193a4b2-0000-7000-8000-0000000000d1";
    const w = await wire("+16135550313", {
      holder: owner,
      state: { ...newState(), userId: owner },
      replies: { ...answers(100, T0), errorText: { id: "ao-x", at: T0 } },
    });
    expect((await w.receive("where is it?")).path).toBe("reply_limit");
    const event = parseUpdate(
      buildEnvelope(orderBookingEvents["order.cancelled"], {
        data: {
          orderId: order,
          ref: "D4821",
          by: "system",
          reason: "not ready in time",
          refundCents: 3447,
        },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `${order}:cancelled`,
      }),
    );
    if (event === undefined || "invalid" in event) throw new Error("not an update");
    const told = await w.stub.notify({
      event,
      ref: "D4821",
      facts: { vendorName: "Real Store", status: "CANCELLED" },
      ownerId: owner,
    });
    expect(told).toBe("sent");
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain("D4821");
    expect((await w.stored())?.answers).toHaveLength(100);
  });

  it("erasure removes the counts with everything else", async () => {
    const w = await wire("+16135550311", { answer: true });
    await w.receive("hello");
    await w.stub.erase();
    expect(await w.stored()).toBeUndefined();
  });
});
