import {
  messagingGatewayEvents,
  orderBookingEvents,
  render,
  TEMPLATES,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { buildEnvelope, normalize, RpcError } from "@heydovo/sdk";
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationDO } from "../src/conversation";
import handler from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { ANSWERS_PER_HOUR, noReplies, YES_ROOM } from "../src/limits";
import { offerIds, readAnswer, READING_MS } from "../src/offers";
import type { OpenOffer } from "../src/offers";
import { servicesFrom } from "../src/services";
import type { Relay } from "../src/services";
import { newState } from "../src/state";
import type { ConversationState } from "../src/state";
import { runTurn } from "../src/turn";
import type { Inbound } from "../src/turn";
import type { UserProfile } from "../src/types";
import { parseUpdate, updateFor } from "../src/updates";
import type { StatusFacts, UpdateEvent } from "../src/updates";
import { CUSTOMER, received, silentLog, withSummary } from "./helpers";

/**
 * "No courier can be had" (D-250, D-241): one offer per order, pick it up or cancel, answered by a
 * button or the customer's own words, matched in code and never by the model; an opt-out closes it
 * here, and order-booking cancels the order (D-060, D-111, D-112).
 */

const ORDER = "0193a4b2-0000-7000-8000-0000000000d1";
const OTHER = "0193a4b2-0000-7000-8000-0000000000d2";
const OWNER = "0193a4b2-0000-7000-8000-0000000000a1";
const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-12-04T21:00:00Z");

const noCourier = (data: Record<string, unknown> = {}, now = Date.now()) =>
  buildEnvelope(orderBookingEvents["delivery.no_courier"], {
    data: {
      orderId: ORDER,
      ref: "D4821",
      userId: OWNER,
      pickupRefundCents: 735,
      cancelRefundCents: 3447,
      replyBy: new Date(now + 2 * HOUR).toISOString(),
      ...data,
    },
    actor: { kind: "system" },
    correlationId: uuidv7(),
    idempotencyKey: `${ORDER}:no-courier`,
  } as never);

const parsed = (body: unknown): UpdateEvent => {
  const event = parseUpdate(body);
  if (event === undefined || "invalid" in event) throw new Error("not an update");
  return event;
};

const FACTS: StatusFacts = { vendorName: "Real Store", status: "READY", fulfilment: "delivery" };

describe("the refund reasons (src/updates.ts)", () => {
  const refund = (reasonKind: string) =>
    updateFor(
      parsed(
        buildEnvelope(walletPaymentsEvents["refund.issued"], {
          data: {
            refundId: uuidv7(),
            refType: "order",
            refId: ORDER,
            userId: OWNER,
            amountCents: 735,
            destination: "card",
            reasonKind,
          },
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: `test-${uuidv7()}`,
        } as never),
      ),
      FACTS,
      "D4821",
      NOW,
      "en",
    );

  it("no_courier says nothing (order.cancelled tells it); no_courier_pickup is told as over_cap_pickup is", () => {
    expect(refund("no_courier")).toBeUndefined();
    expect(refund("over_cap_cancel")).toBeUndefined();
    expect(refund("no_courier_pickup")).toEqual({
      key: "refund.issued",
      vars: { ref: "D4821", amountCents: 735, refundTo: "card" },
    });
    expect(refund("no_courier_pickup")).toEqual(refund("over_cap_pickup"));
  });
});

describe("the offer's text (src/updates.ts)", () => {
  const at = (now: number, facts: Partial<StatusFacts> = {}, locale: "en" | "fr" = "en") =>
    updateFor(parsed(noCourier({}, NOW)), { ...FACTS, ...facts }, "D4821", now, locale);
  const words = (now: number, locale: "en" | "fr") => {
    const update = at(now, {}, locale);
    if (update === undefined) throw new Error("no offer");
    return render(
      TEMPLATES[update.key] as Parameters<typeof render>[0],
      locale,
      update.vars as never,
    );
  };

  it("offers pickup or a full refund, with the whole hours left, in English and French", () => {
    expect(words(NOW, "en").text).toBe(
      "Order D4821 from Real Store is ready, but we can't find a driver. You can pick it up at the store and get $7.35 back for the delivery, or we can cancel it and refund you in full, $34.47. If I don't hear from you, we'll keep looking for 2 more hours, then cancel it with the full refund. Which would you like?",
    );
    expect(words(NOW, "fr").text).toContain("nous ne trouvons pas de livreur");
    expect(words(NOW + 1, "en").text).toContain("keep looking for 1 more hour,");
    expect(words(NOW + 1.5 * HOUR, "en").text).toContain("keep looking a little longer,");
  });

  it("nothing once replyBy has passed, nor for an order no longer waiting for its driver", () => {
    expect(at(NOW + 2 * HOUR - 1)).toBeDefined();
    expect(at(NOW + 2 * HOUR)).toBeUndefined();
    for (const status of ["COURIER_ASSIGNED", "PICKED_UP", "CANCELLED", "READY_FOR_PICKUP"]) {
      expect(at(NOW, { status }), status).toBeUndefined();
    }
  });

  /** messaging-gateway's src/keywords.ts: alone in a message, each opts the customer out. */
  const OPT_OUT = [
    "stop",
    "stopall",
    "stop all",
    "unsubscribe",
    "cancel",
    "end",
    "quit",
    "revoke",
    "opt out",
    "optout",
    "arret",
    "arreter",
  ];

  it("never invites a lone opt-out word: no label is one, and the text names none to send back", () => {
    for (const locale of ["en", "fr"] as const) {
      const { text, rich } = words(NOW, locale);
      for (const button of rich?.buttons ?? []) {
        expect(OPT_OUT).not.toContain(normalize(button.label));
      }
      expect(text).not.toMatch(/\b(CANCEL|STOP|END|QUIT|ARR[EÊ]T)\b/);
      expect(text).not.toMatch(/\b(reply|type|text|send|répondez|écrivez|tapez|envoyez)\b/i);
      expect(text).not.toMatch(/["“«]/);
    }
  });
});

describe("readAnswer: the customer's own words (src/offers.ts)", () => {
  it.each([
    "I'll pick it up",
    "ill pick it up",
    "I’ll pick it up.",
    "pickup is fine",
    "pick up is fine with me",
    "Pick it up",
    "pickup",
    "pick-up please",
    "ok I'll pick it up myself, thanks!",
    "I can pick it up in 20 minutes",
    "I will come and get it",
    "I'd rather pick it up",
    "I'll go grab it",
    "I'm coming to pick it up",
    "yes, pickup works for me",
    "let's do pickup",
    "switch it to pickup please",
    "I'll take the pickup option",
    "no problem, I'll pick up my order",
    "je vais passer la chercher",
    "Je vais la chercher",
    "j'irai la chercher",
    "jirai la chercher",
    "je passe la chercher",
    "je vais passer chercher ma commande",
    "Passer la chercher",
    "je vais aller la récupérer moi-même",
    "je vais passer la prendre",
    "j'irai la prendre",
    "ramassage",
    "la cueillette me va",
    "ok pour le ramassage",
    "d'accord, je préfère le ramassage svp",
  ])("pickup: %s", (text) => {
    expect(readAnswer(text)).toMatchObject({ choice: "pickup", refs: [] });
  });

  it.each([
    "ok cancel it please",
    "cancel",
    "Cancel order",
    "cancel the order",
    "please cancel my order",
    "just cancel it, thanks",
    "yes cancel it",
    "you can cancel it",
    "go ahead and cancel",
    "I'd like to cancel",
    "I want to cancel it and get a full refund",
    "cancel and refund me",
    "I'll take the full refund",
    "annulez la commande",
    "Annuler la commande",
    "annulez-la svp",
    "ok annule",
    "vous pouvez l'annuler",
    "je préfère annuler la commande",
    "j'aimerais annuler",
    "je prends le remboursement complet",
    "I'd prefer the full refund",
    "ok pour annuler",
    "oui, d'accord pour annuler la commande",
  ])("cancel: %s", (text) => {
    expect(readAnswer(text)).toMatchObject({ choice: "cancel", refs: [] });
  });

  it.each([
    "yes",
    "ok",
    "oui",
    "pay",
    "I'll pay the extra",
    "don't cancel",
    "do not cancel it",
    "I can't pick it up",
    "I cannot pick it up",
    "pickup is not possible",
    "cancel?",
    "can I pick it up?",
    "should I cancel it",
    "cancel if you can't find a driver by 6",
    "pick it up or cancel",
    "I'll pick it up tomorrow",
    "cancel the delivery",
    "cancel my subscription",
    "I already picked it up",
    "no cancel",
    "cancel it 👎",
    "ne l'annulez pas",
    "n'annulez pas la commande",
    "annulez pas la commande",
    "je ne peux pas passer la chercher",
    "je ne vais pas la chercher",
    "annuler?",
    "",
    "[REDACTED] cancel it",
    `${"please ".repeat(400)}cancel it`,
  ])("neither: %s", (text) => {
    expect(readAnswer(text).choice).toBeUndefined();
  });

  /** Each can be about something else: another order, how to do it, answering the door. */
  const UNCLEAR = [
    "full refund",
    "a full refund please",
    "give me my full refund",
    "I want a full refund",
    "I'd like my full refund",
    "refund me in full",
    "remboursement complet",
    "je veux le remboursement complet",
    "pour annuler",
    "pour annuler svp",
    "I'll get it",
    "ok ill get it",
    "I'll grab it",
    "je vais la prendre",
    "ok je vais les prendre",
  ];

  it.each(UNCLEAR)("not on its own, but asked about: %s", async (text) => {
    expect(readAnswer(text).choice).toBeUndefined();
    const t = table(stateWith([offer()]));
    expect((await t.say(text)).path).toBe("offer_asked_again");
    expect(t.choices).toEqual([]);
  });

  it("reads the order a message names, with or without its letter", () => {
    expect(readAnswer("cancel order D4821 please")).toMatchObject({
      choice: "cancel",
      refs: ["d4821"],
    });
    expect(readAnswer("I'll pick up #D4821")).toMatchObject({ choice: "pickup", refs: ["d4821"] });
    expect(readAnswer("annulez la commande 4821")).toMatchObject({
      choice: "cancel",
      refs: ["4821"],
    });
    expect(readAnswer("cancel D4821 and D4822").refs).toEqual(["d4821", "d4822"]);
  });
});

const holder: UserProfile = {
  userId: OWNER,
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  frozen: false,
};

const offer = (over: Partial<OpenOffer> = {}): OpenOffer => ({
  refId: ORDER,
  ref: "D4821",
  userId: OWNER,
  vendorName: "Real Store",
  pickupRefundCents: 735,
  cancelRefundCents: 3447,
  replyBy: NOW + 2 * HOUR - 60_000,
  sentAt: NOW - 60_000,
  readFrom: NOW - 60_000 + READING_MS,
  seq: 5,
  ...over,
});
const second = (over: Partial<OpenOffer> = {}) =>
  offer({ refId: OTHER, ref: "D4822", vendorName: "Corner Store", ...over });

/** A conversation whose last message is the offer (seq 5), unless told otherwise. */
const stateWith = (offers: OpenOffer[], over: Partial<ConversationState> = {}) => ({
  ...newState(),
  seq: 5,
  userId: OWNER,
  welcomed: true,
  offers,
  ...over,
});

interface Choice {
  orderId: string;
  userId: string;
  choice: string;
  idempotencyKey: string;
}

/** Turns through src/turn.ts with a stand-in order-booking and a model that says "model reply". */
function table(state: ConversationState, now = NOW) {
  const choices: Choice[] = [];
  const failures: Error[] = [];
  const asked: string[] = [];
  const lookups: unknown[] = [];
  /** What order-booking's getStatus says next; then an order still waiting for a driver. */
  const statuses: (Error | { status: string; courierTrackingUrl?: string })[] = [];
  const people = { holder };
  let modelCalls = 0;
  let reply = "Anything else?";
  const relay: Relay = (request) => {
    modelCalls += 1;
    asked.push(JSON.stringify(request.messages.slice(1)));
    return Promise.resolve({
      kind: "ok",
      content: reply,
      toolCalls: undefined,
      model: "test",
      usage: { promptTokens: 1, completionTokens: 1 },
    });
  };
  const say = (
    what: string | { button: string; label?: string } | { photo: string } | { pin: string },
    { at = now, key = `ao-${uuidv7()}`, replies = noReplies(), clock = now } = {},
  ) => {
    const base = { providerMessageId: `msg-${uuidv7()}`, redactions: [], at };
    const inbound: Inbound =
      typeof what === "string"
        ? { ...base, type: "text", textRedacted: what }
        : "photo" in what
          ? { ...base, type: "media", textRedacted: what.photo }
          : "pin" in what
            ? { ...base, type: "text", textRedacted: what.pin, redactions: ["pin"] }
            : {
                ...base,
                type: "button",
                textRedacted: what.label ?? "Pick it up",
                buttonId: what.button,
              };
    return runTurn(state, inbound, {
      relay,
      services: {
        ...servicesFrom({}),
        user: { getByPhone: () => Promise.resolve(people.holder) },
        orders: {
          getStatus: (input: unknown) => {
            lookups.push(input);
            const next = statuses.shift() ?? { status: "READY" };
            return next instanceof Error
              ? Promise.reject(next)
              : Promise.resolve({ vendorName: "Real Store", fulfilment: "delivery", ...next });
          },
          chooseOverCapOption: (input: Choice) => {
            choices.push(input);
            const failure = failures.shift();
            if (failure !== undefined) return Promise.reject(failure);
            const cancel = input.choice === "cancel";
            return Promise.resolve({
              ref: input.orderId === ORDER ? "D4821" : "D4822",
              status: cancel ? "CANCELLED" : "READY_FOR_PICKUP",
              refundCents: cancel ? 3447 : 735,
            });
          },
        },
      } as unknown as ReturnType<typeof servicesFrom>,
      phoneE164: CUSTOMER,
      ourNumber: "+16135550199",
      now: () => clock,
      log: silentLog,
      correlationId: uuidv7(),
      keyBase: key,
      bookings: true,
      replies,
    });
  };
  return {
    state,
    choices,
    failures,
    asked,
    lookups,
    statuses,
    people,
    say,
    models: () => modelCalls,
    answerWith: (text: string) => (reply = text),
  };
}

const refused = (code: "INVALID_TRANSITION" | "NOT_FOUND" | "UNAVAILABLE") =>
  new RpcError("order-booking-service.chooseOverCapOption", code, code === "NOT_FOUND" ? 404 : 409);

describe("an answer to the offer (src/turn.ts)", () => {
  it("'ok cancel it please' cancels, once, and says so with the refund; no model", async () => {
    const t = table(stateWith([offer()]));
    const out = await t.say("ok cancel it please", { key: "ao-unit-1" });
    expect(t.choices).toEqual([
      {
        orderId: ORDER,
        userId: OWNER,
        choice: "cancel",
        idempotencyKey: "ao-unit-1:offer:D4821",
      },
    ]);
    expect(out).toMatchObject({ path: "offer_answered", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.text)).toEqual([
      "Order D4821 is cancelled as you asked. $34.47 goes back to your card within 5 to 10 business days.",
    ]);
    // order.cancelled from order-booking says the same: not told twice.
    expect(t.state.recent).toContain(`cancelled:${ORDER}`);
    expect(t.models()).toBe(0);
  });

  it("'I'll pick it up' switches it; the code and the refund come with their own events, so nothing is said here", async () => {
    const t = table(stateWith([offer()]));
    const out = await t.say("I'll pick it up");
    expect(t.choices.map((c) => c.choice)).toEqual(["pickup"]);
    expect(out).toMatchObject({ path: "offer_answered", outgoing: [], modelCalls: 0 });
  });

  it("'annulez la commande' is answered in French", async () => {
    const t = table(stateWith([offer()]));
    const out = await t.say("annulez la commande");
    expect(out.outgoing[0]?.text).toContain("La commande D4821 est annulée");
  });

  it("the history says what came of it, so the model never does it again", async () => {
    const t = table(stateWith([offer()]));
    await t.say("ok cancel it please");
    await t.say("thanks");
    expect(t.asked[0]).toContain("ok cancel it please");
    expect(t.asked[0]).toContain("D4821: cancelled, already done");
  });

  it("each button names its order: the answer lands there with two offers open", async () => {
    const t = table(stateWith([offer(), second()]));
    await t.say({ button: offerIds("D4821").cancel, label: "Cancel order" });
    await t.say({ button: offerIds("D4822").pickup });
    expect(t.choices.map((c) => [c.orderId, c.choice])).toEqual([
      [ORDER, "cancel"],
      [OTHER, "pickup"],
    ]);
  });

  it("a repeated answer does nothing more and says nothing", async () => {
    const t = table(stateWith([offer()]));
    await t.say("I'll pick it up");
    expect(await t.say("I'll pick it up")).toMatchObject({ path: "offer_repeated", outgoing: [] });
    expect(await t.say({ button: offerIds("D4821").pickup })).toMatchObject({
      path: "offer_repeated",
      outgoing: [],
    });
    expect(t.choices).toHaveLength(1);
    expect(t.models()).toBe(0);
  });

  it("minutes later the same words are no repeat: the conversation answers them", async () => {
    const t = table(stateWith([offer()]));
    await t.say("cancel it please");
    const later = NOW + 3 * 60_000;
    expect((await t.say("cancel it please", { at: later, clock: later })).path).toBe("model");
    expect(t.choices).toHaveLength(1);
  });

  it("the other button after an answer changes nothing: the model hears it was closed, with its order", async () => {
    const t = table(stateWith([offer()]));
    await t.say("I'll pick it up");
    const out = await t.say({ button: offerIds("D4821").cancel, label: "Cancel order" });
    expect(out.path).toBe("model");
    expect(t.choices).toHaveLength(1);
    expect(t.asked[0]).toContain("order D4821");
    expect(t.asked[0]).toContain("no longer open");
  });

  it("after replyBy a word or a button is no answer", async () => {
    const t = table(stateWith([offer({ replyBy: NOW })]));
    expect((await t.say("cancel it please")).path).toBe("model");
    expect((await t.say({ button: offerIds("D4821").cancel })).path).toBe("model");
    expect(t.choices).toEqual([]);
  });

  it("'pay' and an over-cap offer's button are no answer to it", async () => {
    const t = table(stateWith([offer({ asked: true })]));
    expect((await t.say("pay")).path).toBe("model");
    expect((await t.say({ button: "overcap:cancel" })).path).toBe("model");
    expect((await t.say({ button: "overcap:pickup" })).path).toBe("model");
    expect(t.choices).toEqual([]);
  });

  it("order-booking says the offer is closed (a driver was found): it closes here too, and the message goes on", async () => {
    for (const code of ["INVALID_TRANSITION", "NOT_FOUND"] as const) {
      const t = table(stateWith([offer()]));
      t.failures.push(refused(code));
      expect((await t.say("ok cancel it please")).path, code).toBe("model");
      expect((await t.say("ok cancel it please")).path, code).toBe("model");
      expect(t.choices, code).toHaveLength(1);
      expect(t.state.recent).not.toContain(`cancelled:${ORDER}`);
    }
  });

  it("order-booking down: the customer is told, the offer stays, and the next answer has its own key", async () => {
    const t = table(stateWith([offer()]));
    t.failures.push(refused("UNAVAILABLE"));
    const out = await t.say("cancel it please");
    expect(out).toMatchObject({ path: "offer_answered", approved: true });
    expect(out.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
    expect(await t.say("cancel it please")).toMatchObject({ path: "offer_answered" });
    expect(t.choices).toHaveLength(2);
    expect(new Set(t.choices.map((c) => c.idempotencyKey)).size).toBe(2);
  });

  it("past the limit on answers an answer still has the room of an explicit yes, and no more", async () => {
    const answers = (n: number) => ({
      answers: Array.from({ length: n }, (_, i) => ({ id: `t${String(i)}`, at: NOW - 60_000 })),
    });
    const past = table(stateWith([offer()]));
    const silent = await past.say("cancel it please", {
      replies: answers(ANSWERS_PER_HOUR + YES_ROOM),
    });
    expect(silent.path).toBe("reply_limit");
    expect(past.choices).toEqual([]);
    const t = table(stateWith([offer()]));
    const out = await t.say("cancel it please", { replies: answers(ANSWERS_PER_HOUR) });
    expect(out.path).toBe("offer_answered");
    expect(t.choices).toHaveLength(1);
  });

  it("someone else on the number now answers nothing of the earlier person's", async () => {
    const t = table(stateWith([offer()], { userId: "0193a4b2-0000-7000-8000-0000000000a9" }));
    expect((await t.say("cancel it please")).path).not.toBe("offer_answered");
    expect(t.choices).toEqual([]);
  });

  it("nor when the conversation did not know its person yet: the offer is over, its order never named to them", async () => {
    for (const text of ["cancel it please", "hmm can I still cancel?"]) {
      const state = stateWith([offer()]);
      const t = table({ ...state, userId: undefined } as unknown as ConversationState);
      t.people.holder = { ...holder, userId: "0193a4b2-0000-7000-8000-0000000000a9" };
      const out = await t.say(text);
      expect(out.path, text).toBe("model");
      expect(out.outgoing.map((m) => m.text).join()).not.toContain("D4821");
      expect(t.choices).toEqual([]);
      expect(t.lookups).toEqual([]);
      expect(t.state.offers ?? []).toEqual([]);
    }
  });
});

describe("an answer that is not clear (src/turn.ts)", () => {
  it("is asked once more at most, then the conversation goes on normally", async () => {
    const t = table(stateWith([offer()]));
    const again = await t.say("hmm can I still cancel?");
    expect(again).toMatchObject({ path: "offer_asked_again", modelCalls: 0 });
    expect(again.outgoing.map((m) => m.source)).toEqual(["delivery.no_courier"]);
    expect(again.outgoing[0]?.text).toContain("Order D4821 from Real Store is ready");
    expect(again.outgoing[0]?.buttons?.map((b) => b.id)).toEqual([
      "nocourier:pickup:D4821",
      "nocourier:cancel:D4821",
    ]);
    for (const text of ["cancel or not?", "yes", "maybe cancel idk", "I'll pick it up"]) {
      expect((await t.say(text)).path, text).toBe("model");
    }
    // After all that, a clear answer names its order.
    expect((await t.say("I'll pick up D4821")).path).toBe("offer_answered");
    expect(t.choices.map((c) => c.choice)).toEqual(["pickup"]);

    // Straight after the question it need not.
    const next = table(stateWith([offer()]));
    await next.say("hmm can I still cancel?");
    expect((await next.say("I'll pick it up")).path).toBe("offer_answered");
  });

  it("a bare yes is never an answer: asked once, then the model's", async () => {
    const t = table(stateWith([offer()]));
    expect((await t.say("yes")).path).toBe("offer_asked_again");
    expect((await t.say("yes")).path).toBe("model");
    expect(t.choices).toEqual([]);
  });

  it("a booking is never what it is about", async () => {
    const t = table(stateWith([offer()]));
    expect((await t.say("cancel my booking with the plumber")).path).toBe("model");
    expect(t.choices).toEqual([]);
  });

  it("a message about something else goes to the model, and leaves the offer open", async () => {
    const t = table(stateWith([offer()]));
    expect((await t.say("do you have plantain today")).path).toBe("model");
    // A yes now answers what Dovo said last, not the offer.
    expect((await t.say("yes")).path).toBe("model");
    expect((await t.say({ button: offerIds("D4821").pickup })).path).toBe("offer_answered");
  });

  const limited = {
    answers: Array.from({ length: ANSWERS_PER_HOUR }, (_, i) => ({
      id: `t${String(i)}`,
      at: NOW - 60_000,
    })),
  };
  /** What the customer writes after the offer, how it is answered, and their next words. */
  it.each([
    {
      name: "their plumber",
      first: "what time is my plumber coming",
      reply: "Your booking B4828 with Joe is confirmed for 3 pm tomorrow.",
      path: "model",
      next: "cancel it",
    },
    {
      name: "leur plombier",
      first: "à quelle heure vient mon plombier",
      reply: "Votre réservation B4828 avec Joe est confirmée pour 15 h demain.",
      path: "model",
      next: "annulez-la",
    },
    {
      name: "another order",
      first: "where is my other order D1111",
      reply: "Order D1111 is being prepared and should be ready around 6 pm.",
      path: "model",
      next: "ok cancel that please",
    },
    {
      name: "une autre commande",
      first: "où est mon autre commande D1111",
      reply: "La commande D1111 est en préparation, prête vers 18 h.",
      path: "model",
      next: "annulez la commande",
    },
    { name: "a photo", first: { photo: "" }, path: "unsupported", next: "cancel it" },
    { name: "une photo", first: { photo: "voici" }, path: "unsupported", next: "annulez ça" },
    { name: "HELP", first: "HELP", path: "help", next: "I'll pick it up" },
    { name: "AIDE", first: "aide", path: "help", next: "je vais passer la chercher" },
    { name: "a hidden PIN", first: { pin: "[PIN]" }, path: "secret", next: "cancel it" },
    { name: "an emergency", first: "I smell gas", path: "emergency", next: "cancel it" },
    {
      name: "past the limit",
      first: "do you have plantain",
      replies: limited,
      path: "reply_limit",
      next: "cancel it",
    },
    {
      name: "au-delà de la limite",
      first: "avez-vous du plantain",
      replies: limited,
      path: "reply_limit",
      next: "annulez-la",
    },
  ])(
    "once they wrote about something else ($name), 'cancel it' is asked about, never taken",
    async ({ first, reply, replies, path, next }) => {
      const t = table(stateWith([offer()]));
      if (reply !== undefined) t.answerWith(reply);
      expect((await t.say(first, replies === undefined ? {} : { replies })).path).toBe(path);
      const again = await t.say(next);
      expect(again.path).toBe("offer_asked_again");
      expect(again.outgoing[0]?.text).toContain("D4821");
      expect(t.choices).toEqual([]);
      // The question named the order, so words straight after it are its answer.
      await t.say(next, { at: NOW + READING_MS });
      expect(t.choices.map((c) => c.orderId)).toEqual([ORDER]);
    },
  );

  it("an answer said again after another subject is no repeat: the conversation answers it", async () => {
    const t = table(stateWith([offer()]));
    await t.say("cancel it");
    await t.say("what time is my plumber coming");
    expect((await t.say("cancel it")).path).toBe("model");
    expect(t.choices).toHaveLength(1);
  });

  it("asks order-booking first: an order no longer waiting for its driver is not asked about, and its offer is over", async () => {
    for (const status of [
      { status: "COURIER_ASSIGNED" },
      { status: "READY_FOR_PICKUP" },
      { status: "CANCELLED" },
      // Booked, and its driver not named yet.
      { status: "READY", courierTrackingUrl: "https://example.com/track" },
      refused("NOT_FOUND"),
    ]) {
      const t = table(stateWith([offer()]));
      t.statuses.push(status);
      const out = await t.say("hmm can I still cancel?");
      expect(out.path, JSON.stringify(status)).toBe("model");
      expect(t.lookups).toEqual([{ refId: ORDER, userId: OWNER }]);
      expect(t.state.offers ?? []).toEqual([]);
      expect((await t.say("cancel D4821")).path).toBe("model");
      expect(t.choices).toEqual([]);
    }
  });

  it("order-booking not answering: nothing is texted that may be untrue; the offer stays, and can still be asked about once", async () => {
    const t = table(stateWith([offer()]));
    t.statuses.push(refused("UNAVAILABLE"));
    const out = await t.say("hmm can I still cancel?");
    expect(out.path).toBe("model");
    expect(out.outgoing.map((m) => m.source)).toEqual(["model"]);
    expect((await t.say("can I still cancel?")).path).toBe("offer_asked_again");
    expect((await t.say("can I still cancel?")).path).toBe("model");
  });

  it("once Dovo has asked something about pickup since, a bare 'pickup' is asked about, never taken", async () => {
    const t = table(stateWith([offer()]));
    t.answerWith("Would you like pickup or delivery for the plantain?");
    await t.say("I need plantain too");
    expect((await t.say("pickup please")).path).toBe("offer_asked_again");
    expect(t.choices).toEqual([]);
    // The question named the order: the next answer is about it, once the text could be read.
    expect((await t.say("pickup please", { at: NOW + READING_MS - 1 })).path).toBe("model");
    const t2 = table(stateWith([offer()]));
    t2.answerWith("Would you like pickup or delivery for the plantain?");
    await t2.say("I need plantain too");
    await t2.say("pickup please");
    expect((await t2.say("pickup please", { at: NOW + READING_MS })).path).toBe("offer_answered");
  });

  it("an answer that names the order is taken whatever was said since; another order's is not", async () => {
    const t = table(stateWith([offer({ unsure: true, asked: true })]));
    expect((await t.say("cancel D9999")).path).toBe("model");
    expect(t.choices).toEqual([]);
    expect((await t.say("cancel D4821 please")).path).toBe("offer_answered");
  });

  it("two offers open: words that name neither are asked about; naming one answers that one", async () => {
    const both = () => [offer({ unsure: true }), second({ unsure: true, seq: 6 })];
    const t = table(stateWith(both(), { seq: 6 }));
    const again = await t.say("cancel it please");
    expect(again.path).toBe("offer_asked_again");
    expect(again.outgoing).toHaveLength(1);
    expect(again.outgoing[0]?.text).toContain("Order D4822 from Corner Store");
    expect(t.choices).toEqual([]);
    await t.say("cancel it please", { at: NOW + READING_MS });
    expect(t.choices.map((c) => [c.orderId, c.choice])).toEqual([[OTHER, "cancel"]]);

    const named = table(stateWith(both(), { seq: 6 }));
    await named.say("I'll pick up D4821");
    expect(named.choices.map((c) => [c.orderId, c.choice])).toEqual([[ORDER, "pickup"]]);
  });

  it("a summary shown since keeps its own yes: nothing about the offer is asked", async () => {
    const { state } = withSummary(NOW - 1_000);
    Object.assign(state, { userId: OWNER, welcomed: true, seq: 7 });
    state.offers = [offer({ unsure: true })];
    const t = table(state);
    // "pickup please" may be about the summary: the model's, not the offer's.
    expect((await t.say("pickup please")).path).toBe("model");
    expect(t.choices).toEqual([]);
  });

  it("a word typed before the offer could be read is not its answer; a button always is", async () => {
    const t = table(stateWith([offer()]));
    const sentAt = NOW - 60_000;
    expect((await t.say("cancel it please", { at: sentAt - 1 })).path).toBe("model");
    expect((await t.say("I'll pick it up", { at: sentAt + READING_MS - 1 })).path).toBe("model");
    expect(t.choices).toEqual([]);
    const tap = table(stateWith([offer()]));
    await tap.say({ button: offerIds("D4821").pickup }, { at: sentAt + 1 });
    expect(tap.choices).toHaveLength(1);
  });
});

describe("while a person from our team has the conversation (src/turn.ts)", () => {
  const handoff = { handoff: true, handoffSince: NOW - HOUR, handoffUserId: OWNER };

  it("words that name the order answer it, without buttons too; the person sees the message and what came of it", async () => {
    const t = table(stateWith([offer()], handoff));
    const out = await t.say("ok cancel order D4821 please");
    expect(out.path).toBe("offer_answered");
    expect(out.outgoing.map((m) => m.source)).toEqual(["order.cancelled"]);
    expect(t.choices).toHaveLength(1);
    expect(t.state.handoff).toBe(true);
    const kept = JSON.stringify(t.state.history);
    expect(kept).toContain("ok cancel order D4821 please");
    expect(kept).toContain("D4821: cancelled, already done");
    expect(kept).toContain("to_our_team");
    expect(t.models()).toBe(0);
    // Sent twice: done once, silent.
    expect(await t.say("ok cancel order D4821 please")).toMatchObject({ outgoing: [] });
    expect(t.choices).toHaveLength(1);
  });

  it("a button answers it too", async () => {
    const t = table(stateWith([offer()], handoff));
    expect((await t.say({ button: offerIds("D4821").pickup })).path).toBe("offer_answered");
  });

  it("any other words stay with the person, straight after the offer too: we never see what they asked", async () => {
    // "Shall I cancel booking B4828?" may be what each of these answers.
    for (const text of ["yes cancel it", "cancel it", "I'll pick it up", "oui annulez-la"]) {
      const t = table(stateWith([offer()], handoff));
      expect(await t.say(text), text).toMatchObject({ path: "handoff_active", outgoing: [] });
      expect(await t.say("hello? can I cancel?")).toMatchObject({
        path: "handoff_active",
        outgoing: [],
      });
      expect(t.choices).toEqual([]);
      expect(t.models()).toBe(0);
      expect((await t.say("cancel order D4821")).path).toBe("offer_answered");
      expect(t.choices).toHaveLength(1);
    }
  });

  it("nor once Dovo is back: words that may still answer the person are asked about first", async () => {
    const ended = table(stateWith([offer()], { ...handoff, handoffSince: NOW - 25 * HOUR }));
    expect((await ended.say("yes cancel it")).path).toBe("offer_asked_again");
    expect(ended.choices).toEqual([]);

    const back = table(stateWith([offer()], handoff));
    expect((await back.say("back to Dovo")).path).toBe("handoff_ended");
    expect((await back.say("cancel it")).path).toBe("offer_asked_again");
    expect(back.choices).toEqual([]);
  });
});

// --- The ConversationDO --------------------------------------------------------------------------

/** A conversation that ordered ORDER; its sends, user-service and order-booking are stand-ins. */
async function conversation(phone: string, over: Partial<ConversationState> = {}) {
  const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
  const sent: { idempotencyKey: string; text: string; buttons?: { id: string }[] }[] = [];
  const choices: Choice[] = [];
  const lookups: unknown[] = [];
  const failures = { send: 0, choose: [] as Error[] };
  const people = { holder: holder as UserProfile | undefined };
  await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
    await ctx.storage.put("phone", phone);
    await ctx.storage.put("state", { ...newState(), userId: OWNER, welcomed: true, ...over });
    const self = instance as unknown as { env: Env };
    self.env = {
      ...self.env,
      USER_SERVICE: {
        getByPhone: () =>
          people.holder === undefined
            ? Promise.reject(new RpcError("user-service.getByPhone", "NOT_FOUND", 404))
            : Promise.resolve(people.holder),
      },
      ORDER_BOOKING: {
        getStatus: (input: { refId: string }) => {
          lookups.push(input);
          return Promise.resolve({
            refType: "order",
            refId: input.refId,
            ref: input.refId === ORDER ? "D4821" : "D4822",
            status: "READY",
            vendorName: "Real Store",
            timeline: [],
          });
        },
        getTrackLink: () =>
          Promise.resolve({
            url: `https://heydovo.test/l/${"b".repeat(43)}`,
            expiresAt: new Date(Date.now() + 7 * 24 * HOUR).toISOString(),
          }),
        chooseOverCapOption: (input: Choice) => {
          choices.push(input);
          const failure = failures.choose.shift();
          if (failure !== undefined) return Promise.reject(failure);
          const cancel = input.choice === "cancel";
          return Promise.resolve({
            ref: input.orderId === ORDER ? "D4821" : "D4822",
            status: cancel ? "CANCELLED" : "READY_FOR_PICKUP",
            refundCents: cancel ? 3447 : 735,
          });
        },
      },
      AUTH_SECURITY: {
        createSecureLink: () =>
          Promise.resolve({
            linkId: OTHER,
            url: `https://heydovo.test/l/${"a".repeat(43)}`,
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }),
      },
      TO_MESSAGING_GATEWAY: {
        send: (m: {
          idempotencyKey: string;
          data: { text: string; buttons?: { id: string }[] };
        }) => {
          if (failures.send > 0) {
            failures.send -= 1;
            return Promise.reject(new Error("queue down"));
          }
          sent.push({
            idempotencyKey: m.idempotencyKey,
            text: m.data.text,
            ...(m.data.buttons === undefined ? {} : { buttons: m.data.buttons }),
          });
          return Promise.resolve();
        },
      },
    } as unknown as Env;
  });
  const state = () =>
    runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      const now = await ctx.storage.get<ConversationState>("state");
      if (now === undefined) throw new Error("no state");
      return now;
    });
  const edit = (change: (state: ConversationState) => void) =>
    runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      const now = await ctx.storage.get<ConversationState>("state");
      if (now === undefined) throw new Error("no state");
      change(now);
      await ctx.storage.put("state", now);
    });
  const notify = (body: unknown, facts: StatusFacts = FACTS, ref = "D4821") =>
    stub.notify({ event: parsed(body), ref, facts, ownerId: OWNER });
  const say = (
    text: string,
    id = `msg-${uuidv7()}`,
    at = Date.now() + READING_MS,
    buttonId?: string,
  ) =>
    stub.receive({
      phoneE164: phone,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: id,
        type: buttonId === undefined ? "text" : "button",
        textRedacted: text,
        redactions: [],
        at,
        ...(buttonId === undefined ? {} : { buttonId }),
      },
    });
  const optOut = (at = Date.now()) => stub.optedOut({ occurredAt: new Date(at).toISOString() });
  return { stub, sent, choices, lookups, failures, people, state, edit, notify, say, optOut };
}

const cancelledEvent = (by = "user") =>
  buildEnvelope(orderBookingEvents["order.cancelled"], {
    data: { orderId: ORDER, ref: "D4821", userId: OWNER, by, reason: "x", refundCents: 3447 },
    actor: { kind: "system" },
    correlationId: uuidv7(),
    idempotencyKey: `${ORDER}:cancelled`,
  } as never);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the offer in the conversation (src/conversation.ts)", () => {
  it("goes once per order with its two buttons, past `recent` and a second event too", async () => {
    const c = await conversation("+16135550431");
    const event = noCourier();
    expect(await c.notify(event)).toBe("sent");
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.idempotencyKey).toBe(`ao-ev-${event.id}:out0`);
    expect(c.sent[0]?.buttons?.map((b) => b.id)).toEqual([
      "nocourier:pickup:D4821",
      "nocourier:cancel:D4821",
    ]);
    expect(await c.notify(event)).toBe("duplicate");
    await c.edit((s) => (s.recent = []));
    expect(await c.notify(event)).toBe("duplicate");
    expect(await c.notify(noCourier())).toBe("duplicate");
    expect(c.sent).toHaveLength(1);
    expect((await c.state()).offers).toHaveLength(1);
  });

  it("nothing is sent or left open once replyBy has passed", async () => {
    const c = await conversation("+16135550432");
    expect(await c.notify(noCourier({ replyBy: new Date(Date.now() - 1).toISOString() }))).toBe(
      "nothing_to_send",
    );
    expect(c.sent).toEqual([]);
    expect((await c.state()).offers ?? []).toEqual([]);
  });

  it("a failed send leaves no offer open; the retry sends it once under the same key", async () => {
    const c = await conversation("+16135550433");
    const event = noCourier();
    c.failures.send = 1;
    await runInDurableObject(c.stub, async (instance: ConversationDO) => {
      await expect(
        instance.notify({ event: parsed(event), ref: "D4821", facts: FACTS, ownerId: OWNER }),
      ).rejects.toThrow("queue down");
    });
    expect((await c.state()).offers ?? []).toEqual([]);
    expect(await c.notify(event)).toBe("sent");
    expect(c.sent.map((m) => m.idempotencyKey)).toEqual([`ao-ev-${event.id}:out0`]);
  });

  it("a summary or a cancel offer still waiting is withdrawn first, so a yes to the offer approves nothing", async () => {
    const waiting = withSummary(Date.now()).state;
    const c = await conversation("+16135550434", {
      ...(waiting.pending === undefined ? {} : { pending: waiting.pending }),
      pendingCancel: {
        ref: "D4900",
        refId: OTHER,
        refundCents: 500,
        paidCents: 500,
        shownAt: Date.now(),
        seq: 1,
      },
    });
    expect(await c.notify(noCourier())).toBe("sent");
    const state = await c.state();
    expect(state.pending).toBeUndefined();
    expect(state.pendingCancel).toBeUndefined();
    // "cancel it" could be about D4900: asked about, never taken.
    expect((await c.say("cancel it")).path).toBe("offer_asked_again");
    expect(c.choices).toEqual([]);
  });

  it("a clear answer cancels and tells it once: order.cancelled after it is not told again", async () => {
    const c = await conversation("+16135550435");
    await c.notify(noCourier());
    expect((await c.say("ok cancel it please")).path).toBe("offer_answered");
    expect(await c.notify(cancelledEvent(), { ...FACTS, status: "CANCELLED" })).toBe("duplicate");
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]?.text).toContain("Order D4821 is cancelled as you asked.");
  });

  it("a failed send after the answer: the same message run again uses the same key and tells it once", async () => {
    const c = await conversation("+16135550436");
    await c.notify(noCourier());
    const again = async () => {
      let path = "";
      await runInDurableObject(c.stub, async (instance: ConversationDO) => {
        c.failures.send = 1;
        const input = {
          phoneE164: "+16135550436",
          correlationId: uuidv7(),
          inbound: {
            providerMessageId: "msg-once",
            type: "text" as const,
            textRedacted: "cancel it please",
            redactions: [],
            at: Date.now() + READING_MS,
          },
        };
        await expect(instance.receive(input)).rejects.toThrow("queue down");
        path = (await instance.receive(input)).path;
      });
      return path;
    };
    expect(await again()).toBe("offer_answered");
    expect(new Set(c.choices.map((x) => x.idempotencyKey)).size).toBe(1);
    expect(c.sent.filter((m) => m.text.includes("is cancelled"))).toHaveLength(1);
  });

  it("told by its event between the failed send and the message run again: not told twice", async () => {
    const c = await conversation("+16135550437");
    await c.notify(noCourier());
    await runInDurableObject(c.stub, async (instance: ConversationDO) => {
      c.failures.send = 1;
      await expect(
        instance.receive({
          phoneE164: "+16135550437",
          correlationId: uuidv7(),
          inbound: {
            providerMessageId: "msg-late",
            type: "text",
            textRedacted: "cancel it please",
            redactions: [],
            at: Date.now() + READING_MS,
          },
        }),
      ).rejects.toThrow("queue down");
    });
    expect(await c.notify(cancelledEvent(), { ...FACTS, status: "CANCELLED" })).toBe("sent");
    expect(await c.say("cancel it please", "msg-late")).toMatchObject({
      path: "offer_repeated",
      outgoing: [],
    });
    expect(c.sent.filter((m) => m.text.includes("is cancelled"))).toHaveLength(1);
  });

  it("the order moving on closes the offer: cancelled, or a driver after all", async () => {
    for (const [phone, body, status] of [
      ["+16135550438", cancelledEvent("system"), "CANCELLED"],
      [
        "+16135550439",
        {
          ...noCourier(),
          type: "delivery.picked_up",
          data: { orderId: ORDER, deliveryId: uuidv7(), provider: "uber_direct" },
        },
        "PICKED_UP",
      ],
    ] as const) {
      const c = await conversation(phone);
      await c.notify(noCourier());
      await c.notify(body, { ...FACTS, status });
      expect((await c.say("I'll pick it up")).path).not.toBe("offer_answered");
      expect(c.choices).toEqual([]);
    }
  });

  it("two offers: a bare 'cancel it' is asked about once and lands on the order that question names", async () => {
    const c = await conversation("+16135550440");
    await c.notify(noCourier());
    await c.notify(noCourier({ orderId: OTHER, ref: "D4822" }), FACTS, "D4822");
    expect((await c.say("cancel it")).path).toBe("offer_asked_again");
    expect(c.choices).toEqual([]);
    expect(c.sent.at(-1)?.text).toContain("Order D4822");
    await c.edit((s) => {
      for (const o of s.offers ?? []) o.readFrom = 0;
    });
    expect((await c.say("cancel it")).path).toBe("offer_answered");
    expect(c.choices.map((x) => x.orderId)).toEqual([OTHER]);
  });

  it("Dovo had just asked about pickup or delivery: a bare 'pickup please' is asked about first", async () => {
    const asked = (text: string, at: number) => ({
      history: [
        { role: "user" as const, content: "plantain please" },
        { role: "assistant" as const, content: text },
      ],
      historyAt: [at, at],
    });
    const now = Date.now();
    const question = "Corner Store has it. Pickup or delivery?";
    const c = await conversation("+16135550453", asked(question, now - 60_000));
    await c.notify(noCourier());
    expect((await c.say("pickup please")).path).toBe("offer_asked_again");
    const old = await conversation("+16135550454", asked(question, now - HOUR));
    await old.notify(noCourier());
    expect((await old.say("pickup please")).path).toBe("offer_answered");
  });

  it("a later update about pickup makes a bare answer unsure, so it is asked about", async () => {
    const c = await conversation("+16135550441");
    await c.notify(noCourier());
    await c.edit((s) => {
      s.refs = [{ refId: OTHER, refType: "order", ref: "P4900" }];
    });
    // Another order's cancellation is told: "cancel it" may now be about that one.
    await c.notify({ ...cancelledEvent("system"), data: cancelData(OTHER) }, FACTS, "D4900");
    expect((await c.say("cancel it please")).path).toBe("offer_asked_again");
    expect(c.choices).toEqual([]);
  });

  it("so does any other text of ours, whatever its words: a pro on the way, a locked PIN", async () => {
    const booking = await conversation("+16135550455");
    await booking.notify(noCourier());
    const onTheWay = buildEnvelope(orderBookingEvents["booking.on_the_way"], {
      data: {
        bookingId: OTHER,
        ref: "B4828",
        userId: OWNER,
        etaAt: new Date(Date.now() + 25 * 60_000).toISOString(),
      },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `${OTHER}:on-the-way`,
    } as never);
    expect(
      await booking.notify(onTheWay, { vendorName: "Joe", status: "ON_THE_WAY" }, "B4828"),
    ).toBe("sent");
    expect((await booking.say("cancel it")).path).toBe("offer_asked_again");
    expect(booking.choices).toEqual([]);

    const locked = await conversation("+16135550456");
    await locked.notify(noCourier());
    const event = {
      id: uuidv7(),
      type: "pin.locked" as const,
      userId: OWNER,
      correlationId: uuidv7(),
      occurredAt: new Date().toISOString(),
      data: {},
    };
    expect(await locked.stub.notice({ event })).toBe("sent");
    expect((await locked.say("cancel it")).path).toBe("offer_asked_again");
    expect(locked.choices).toEqual([]);
  });
});

const cancelData = (orderId: string) => ({
  orderId,
  ref: "D4900",
  userId: OWNER,
  by: "system",
  reason: "delivery failed",
  refundCents: 500,
});

describe("an opt-out while the offer is open (D-060, D-111, D-112)", () => {
  it("closes it: no word or button of it answers it any more, nothing is texted, order-booking is not asked", async () => {
    const c = await conversation("+16135550442");
    await c.notify(noCourier());
    expect(await c.optOut()).toBe("closed");
    expect(c.sent).toHaveLength(1);
    expect(c.choices).toEqual([]);
    expect(c.lookups).toEqual([]);
    expect((await c.state()).offers ?? []).toEqual([]);
    // The event again does nothing more.
    expect(await c.optOut()).toBe("nothing_open");

    // Back with START: order-booking cancels on the opt-out itself (D-112), so nothing here answers.
    for (const [text, button] of [
      ["cancel it please", undefined],
      ["cancel D4821", undefined],
      ["I'll pick it up", undefined],
      ["Cancel order", offerIds("D4821").cancel],
      ["Pick it up", offerIds("D4821").pickup],
    ] as const) {
      const out = await c.say(text, undefined, undefined, button);
      expect(["offer_answered", "offer_asked_again", "offer_repeated"], text).not.toContain(
        out.path,
      );
    }
    expect(c.choices).toEqual([]);
    expect(c.sent.filter((m) => m.text.includes("D4821"))).toHaveLength(1);
    // The offer is not texted again either.
    expect(await c.notify(noCourier())).toBe("duplicate");
  });

  it("order-booking's cancellation is not taken as told: whoever is back with START reads it once", async () => {
    const c = await conversation("+16135550447");
    await c.notify(noCourier());
    await c.optOut();
    expect(await c.notify(cancelledEvent(), { ...FACTS, status: "CANCELLED" })).toBe("sent");
    expect(c.sent.filter((m) => m.text.includes("is cancelled"))).toHaveLength(1);
  });

  it("every offer texted before it closes; one texted after it stays", async () => {
    const c = await conversation("+16135550443");
    await c.notify(noCourier());
    await c.notify(noCourier({ orderId: OTHER, ref: "D4822" }), FACTS, "D4822");
    expect(await c.optOut()).toBe("closed");
    expect((await c.state()).offers ?? []).toEqual([]);

    const early = await conversation("+16135550445");
    await early.notify(noCourier());
    expect(await early.optOut(Date.now() - 60_000)).toBe("nothing_open");
    expect((await early.state()).offers).toHaveLength(1);
  });

  it("an answer already given stands", async () => {
    const c = await conversation("+16135550444");
    await c.notify(noCourier());
    await c.say("I'll pick it up");
    expect(await c.optOut()).toBe("nothing_open");
    expect(c.choices.map((x) => x.choice)).toEqual(["pickup"]);
  });

  it("withdraws a summary or a cancel offer still waiting: the customer was just told it is cancelled", async () => {
    const { state } = withSummary(Date.now());
    const c = await conversation("+16135550446", {
      ...state,
      pendingCancel: {
        ref: "D4900",
        refId: OTHER,
        refundCents: 500,
        paidCents: 500,
        shownAt: Date.now(),
        seq: 1,
      },
    });
    expect(await c.optOut()).toBe("nothing_open");
    expect((await c.state()).pending).toBeUndefined();
    expect((await c.state()).pendingCancel).toBeUndefined();
  });

  it("asks no other service, so none can fail it", async () => {
    const c = await conversation("+16135550448");
    await c.notify(noCourier());
    await runInDurableObject(c.stub, async (instance: ConversationDO) => {
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        USER_SERVICE: undefined,
        ORDER_BOOKING: undefined,
      } as unknown as Env;
      expect(await instance.optedOut({ occurredAt: new Date().toISOString() })).toBe("closed");
    });
  });

  it("a number with no conversation keeps nothing", async () => {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName("+16135550450"));
    expect(await stub.optedOut({ occurredAt: new Date().toISOString() })).toBe("nothing_open");
    await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      expect((await ctx.storage.list()).size).toBe(0);
    });
  });
});

// --- The queue -----------------------------------------------------------------------------------

const worker = handler as ExportedHandler<Env>;
const INBOX = "heydovo-local-agent-orchestrator";

async function deliver(body: unknown, over: object = {}): Promise<string> {
  let told = "nothing";
  const settle = (how: string) => () => {
    if (told === "nothing") told = how;
  };
  const batch = {
    queue: INBOX,
    messages: [
      {
        id: "1",
        timestamp: new Date(),
        attempts: 1,
        body: JSON.parse(JSON.stringify(body)) as unknown,
        ack: settle("ack"),
        retry: settle("retry"),
      },
    ],
    ackAll: settle("ack"),
    retryAll: settle("retry"),
  };
  const ctx = createExecutionContext();
  await worker.queue?.(batch as unknown as MessageBatch, { ...env, ...over }, ctx);
  await waitOnExecutionContext(ctx);
  return told;
}

/** A CONVERSATIONS stand-in that notes which number was asked and with what. */
function conversations(answer: () => Promise<unknown>) {
  const calls: { name: string; method: string; input: unknown }[] = [];
  const CONVERSATIONS = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      optedOut: (input: unknown) => {
        calls.push({ name, method: "optedOut", input });
        return answer();
      },
      receive: (input: unknown) => {
        calls.push({ name, method: "receive", input });
        return answer();
      },
    }),
  };
  return { calls, over: { CONVERSATIONS } };
}

const optedOutEvent = (data: Record<string, unknown> = {}) =>
  buildEnvelope(messagingGatewayEvents["messaging.opted_out"], {
    data: { phoneE164: "+16135550451", keyword: "CANCEL", ...data },
    actor: { kind: "system" },
    correlationId: uuidv7(),
    idempotencyKey: `test-${uuidv7()}`,
  } as never);

describe("on the queue (src/index.ts)", () => {
  it("the offer goes only with PICKUP_READY_ENABLED: a pickup's code comes in that text", async () => {
    // The database is a closed port here: going on to look the order up is a retry.
    expect(await deliver(noCourier())).toBe("ack");
    expect(await deliver(noCourier(), { PICKUP_READY_ENABLED: "true" })).toBe("retry");
    expect(
      await deliver(noCourier(), { PICKUP_READY_ENABLED: "true", AGENT_ENABLED: "false" }),
    ).toBe("ack");
  });

  it("messaging.opted_out goes to its number's conversation with when it was sent, whatever this feature's flag; its failure is retried", async () => {
    const event = optedOutEvent();
    for (const flag of ["true", "false"]) {
      const ok = conversations(() => Promise.resolve("closed"));
      expect(await deliver(event, { ...ok.over, PICKUP_READY_ENABLED: flag })).toBe("ack");
      expect(ok.calls).toEqual([
        {
          name: "+16135550451",
          method: "optedOut",
          input: { occurredAt: event.occurredAt },
        },
      ]);
    }
    const down = conversations(() => Promise.reject(new Error("down")));
    expect(await deliver(event, down.over)).toBe("retry");
  });

  it("with the agent off, or an event that breaks its contract: acked, nobody asked; the number is never logged", async () => {
    const logs = vi.spyOn(console, "log");
    const c = conversations(() => Promise.resolve("closed"));
    expect(await deliver(optedOutEvent(), { ...c.over, AGENT_ENABLED: "false" })).toBe("ack");
    expect(await deliver({ ...optedOutEvent(), data: { keyword: "STOP" } }, c.over)).toBe("ack");
    expect(c.calls).toEqual([]);
    await deliver(optedOutEvent(), c.over);
    expect(logs.mock.calls.map((l) => String(l[0])).join("\n")).not.toContain("6135550451");
  });

  it("a customer's message carries when it came in, for words typed before an offer", async () => {
    const c = conversations(() => Promise.resolve({}));
    const event = received({ occurredAt: "2026-12-04T21:00:00.000Z" });
    expect(await deliver(event, c.over)).toBe("ack");
    expect(c.calls[0]).toMatchObject({ input: { inbound: { at: NOW } } });
  });
});
