import type { Locale, TemplateKey } from "@heydovo/contracts";
import { cancelDecision, decideConsent, normalize, RpcError, SUMMARY_TTL_MS } from "@heydovo/sdk";
import type { IncomingMessage } from "@heydovo/sdk";

import { classifierMessages, parseVerdict } from "./consent";
import type { Logger } from "./lib/logger";
import { HELP_PAST_LIMIT_EVERY_MS, isDue, pastLimit, safetyDue } from "./limits";
import type { LimitWindow, Replies } from "./limits";
import { fromTemplate } from "./messages";
import type { Outgoing } from "./messages";
import {
  askAgain,
  choose,
  closeOffer,
  keepOffers,
  makeUnsure,
  readReply,
  stillOffered,
} from "./offers";
import type { OfferChoice } from "./offers";
import {
  asksForDovo,
  detectLocale,
  emergencyHazard,
  mentionedHazard,
  redactionReply,
} from "./prechecks";
import { buildMessages, customerTurn, staffTurn, untrusted } from "./prompt";
import type { AccountNote } from "./prompt";
import { allowSetFrom, filterReply } from "./reply-filter";
import type { Relay, Services } from "./services";
import { commitHistory, startFresh } from "./state";
import type { ConversationState, PendingCancel } from "./state";
import { cancelConfirmed, confirm, PHASE1_TOOLS, relayTools, runTool } from "./tools";
import type { RouteNote, ToolContext } from "./tools";
import type { RedactionKind, RelayMessage, UserProfile } from "./types";

/**
 * One customer turn (this folder's CLAUDE.md, "Flow per inbound message"), in this order:
 * 1. the checks that need no model: emergency words, the limit on answers to one number
 *    (src/limits.ts: past it the turn is silent and asks nothing of anyone, unless the message is
 *    an explicit yes), the `secret.*` templates, a human takeover (silent, unless the whole message
 *    asks for Dovo back, D-150). While a person has the conversation, what the customer writes is
 *    kept in the history for that person, whichever of these answers it (`staffTurn`, D-246). An
 *    open "no courier" offer (src/offers.ts, D-250) is answered then too, by its button or by words
 *    that name its order: the person reads the rest;
 * 2. a summary approved by its button or an obvious word: our code texts the link, no model. Then
 *    the answer to an open "no courier" offer, or the one repeat of its question;
 * 3. the model through the relay; a refusal (the kill switch, a budget) gets the fixed reply and
 *    a failure `error.generic` (D-075, D-078 rule 8), with no model text;
 * 4. tool calls through the registry (at most 12 a turn, 4 model calls, the consent classifier's
 *    included);
 * 5. the reply filter on model text: one regeneration, then `error.generic` (§23).
 */

export interface Inbound {
  providerMessageId: string;
  type: "text" | "button" | "list" | "location" | "media" | "flow";
  textRedacted: string;
  redactions: readonly RedactionKind[];
  buttonId?: string;
  /** When it came in (ms, `message.received`'s own time); none: now. */
  at?: number;
}

export interface TurnDeps {
  relay: Relay;
  services: Services;
  phoneE164: string;
  ourNumber: string;
  now: () => number;
  log: Logger;
  correlationId: string;
  /** For idempotency keys: a stable, key-safe digest of the inbound message id. */
  keyBase: string;
  /** BOOKINGS_ENABLED is "true" (D-177): trades offered. */
  bookings: boolean;
  /** How often this number was answered lately (src/limits.ts), read only: the DO writes it. */
  replies: Replies;
}

export interface TurnOutcome {
  outgoing: Outgoing[];
  /** What decided the turn, for the log and the tests: never text. */
  path:
    | "emergency"
    | "reply_limit"
    | "secret"
    | "help"
    | "onboarding"
    | "cancel_fast_path"
    | "handoff_active"
    | "handoff_ended"
    | "unsupported"
    | "consent_fast_path"
    | "offer_answered"
    | "offer_asked_again"
    | "offer_repeated"
    | "fixed_reply"
    | "model_failed"
    | "model"
    | "tool_template"
    | "filter_blocked";
  modelCalls: number;
  /** The limit this turn was past (path `reply_limit`), for the DO's one report per window. */
  limit?: LimitWindow;
  /** HELP / AIDE answered past a limit: its own mark, once a day, not a counted answer. */
  helpPastLimit?: true;
  /** The message was an explicit yes: its answer always goes, the fixed error text included. */
  approved?: true;
  /** For agent_logs (src/db.ts): names and codes only. */
  log?: TurnLogFacts;
}

export interface TurnLogFacts {
  tools: { name: string; outcome: string }[];
  blocks: string[];
  model?: string;
  promptTokens: number;
  completionTokens: number;
  /** Orders and bookings this turn learned about, for status updates (agent.routes). */
  routes: RouteNote[];
  /**
   * A handoff this turn started (handoff.requested), or the one it ended (handoff.ended): by its
   * timeout, or by the customer asking for Dovo back (D-150).
   */
  handoff?: { userId: string; reason: "user_asked" | "clarification_failed" | "frustration" };
  handoffEnded?: { userId: string; reason: HandoffEnd };
  /** The sender's user id, once user-service answered (agent.conversations.user_id). */
  userId?: string;
  /** This turn found a new person on the number (D-135 item 3): the earlier one's rows leave. */
  ownerChanged?: boolean;
}

/**
 * A human takeover with no word from staff ends after this long and the agent answers again
 * (handoff.ended, reason timed_out). [CONFIRM owner]: no duration is decided; admin-service (step 19)
 * has no way yet to end one itself.
 */
export const HANDOFF_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** How a handoff ended here (packages/contracts `HandoffEndReason`; `staff_ended` is admin's). */
type HandoffEnd = "timed_out" | "user_ended";

/** A message that is only HELP or AIDE (D-048): the carrier-required help, no model. */
const HELP_WORDS = new Set(["help", "aide"]);

const MAX_MODEL_CALLS = 4;
const MAX_TOOL_CALLS = 12;

export async function runTurn(
  state: ConversationState,
  inbound: Inbound,
  deps: TurnDeps,
): Promise<TurnOutcome> {
  state.seq += 1;
  const seq = state.seq;
  // A cancel offer answers only the very next message, whatever path this turn takes (D-075).
  let offer = state.pendingCancel;
  delete state.pendingCancel;
  const text = inbound.textRedacted;
  if (text !== "") state.locale = detectLocale(text, state.locale);
  const locale: Locale = state.locale;
  const facts: TurnLogFacts = {
    tools: [],
    blocks: [],
    promptTokens: 0,
    completionTokens: 0,
    routes: [],
  };
  const now = deps.now();
  const message = messageOf(inbound, seq);
  const approves =
    message !== undefined &&
    (cancelApproved(offer, message, now) ||
      decideConsent({ pending: state.pending, message, latestCustomerSeq: seq, now }).result ===
        "approved");
  // What the message is to an open "no courier" offer. Read here, before a turn past the limit ends:
  // a clear answer has the room of an explicit yes.
  keepOffers(state, (o) => now < o.replyBy);
  const toOffer =
    message === undefined || approves
      ? ({ kind: "none" } as const)
      : readReply(state, {
          text,
          ...(inbound.buttonId === undefined ? {} : { buttonId: inbound.buttonId }),
          at: inbound.at ?? now,
          seq,
          now,
        });
  const yes = approves || toOffer.kind === "answer";
  const done = (
    path: TurnOutcome["path"],
    outgoing: Outgoing[],
    modelCalls = 0,
    about?: string,
  ): TurnOutcome => {
    state.seq += outgoing.length;
    // The customer wrote about something else (whoever reads it, if anyone): the next "cancel it" may
    // be about that. `about`: the offer this message answers, or that is asked about again.
    if (path !== "offer_repeated") makeUnsure(state, about);
    return { outgoing, path, modelCalls, ...(yes ? { approved: true } : {}), log: facts };
  };
  // A person has the conversation: handed over, and not yet given back by the timeout below.
  const withPerson = () => state.handoff && now - (state.handoffSince ?? 0) < HANDOFF_TIMEOUT_MS;
  // How the checks before the model end. A person has the conversation: the message is kept for them
  // (D-246), marked so that Dovo, once back, reads it only as background.
  const checked = (
    path: TurnOutcome["path"],
    outgoing: Outgoing[],
    note = "",
    about?: string,
  ): TurnOutcome => {
    if (withPerson()) {
      commitHistory(state, [...state.history, staffTurn(`${wordsOf(inbound)}${note}`)], now);
    }
    return done(path, outgoing, 0, about);
  };
  const generic = () => fromTemplate("error.generic", locale, {});
  // The sender's account, loaded once per turn: user-service's profile, or a pending user created
  // for a new number (§10), so the conversation knows its user id (agent.conversations, erasure).
  let cachedAccount: Promise<Account> | undefined;
  const account = () => {
    cachedAccount ??= loadAccount(deps, state.locale).then((found) => {
      const owner = found.profile?.userId;
      if (owner === undefined) return found;
      // Someone else now has this number (D-135 item 3): they start a fresh conversation.
      if (state.userId !== undefined && state.userId !== owner) {
        startFresh(state, owner);
        offer = undefined;
        facts.ownerChanged = true;
      }
      state.userId = owner;
      facts.userId = owner;
      // Another person's offer is over, and its order is never named to this one.
      keepOffers(state, (o) => o.userId === owner);
      return found;
    });
    return cachedAccount;
  };
  // The answer to an offer, carried out; undefined: not one, or the offer is no longer open (a new
  // person has the number, a courier was booked meanwhile), and the message goes on normally.
  const answered = async (): Promise<
    { outgoing: Outgoing[]; note: string; refId: string } | undefined
  > => {
    if (toOffer.kind !== "answer") return undefined;
    const { offer: about, choice } = toOffer;
    const failed = { outgoing: [generic()], note: "", refId: about.refId };
    const profile = (await account()).profile;
    if (state.offers?.includes(about) !== true) return undefined;
    const orders = deps.services.orders;
    if (profile === undefined || orders === undefined) return failed;
    try {
      const out = await choose(orders, state, about, choice, deps.keyBase, deps.correlationId, now);
      if (out === "over") return undefined;
      return choice === "pickup"
        ? { ...failed, outgoing: [], note: ` (order ${about.ref}: now a pickup, already done)` }
        : {
            ...failed,
            outgoing: [
              fromTemplate("order.cancelled", locale, {
                ref: about.ref,
                reason: "customer",
                refundCents: out.refundCents,
                refundTo: "card",
              }),
            ],
            note: ` (order ${about.ref}: cancelled, already done)`,
          };
    } catch (error) {
      deps.log.warn("offer_answer_failed", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
      return failed;
    }
  };

  // 1. No model: an emergency, the limit, then a hidden secret, then a person in charge.
  // The safety text has only its own limits. The same words again within them are an ordinary
  // message: the text asks the customer to write once safe, and the model answers (prompt rule 8).
  const hazard = emergencyHazard(text);
  if (hazard !== undefined && safetyDue(deps.replies, deps.keyBase, now)) {
    return checked("emergency", [fromTemplate("emergency.safety_first", locale, { hazard })]);
  }
  // Before any other service or the model is asked: past the limit a turn costs nothing. An
  // explicit yes has a little more room and is then handled as any other (src/limits.ts).
  const limit = pastLimit(deps.replies, deps.keyBase, now, yes);
  const helpWord = normalize(text);
  const help = () => {
    // AIDE is the French keyword: answer it in French whatever the stored language.
    if (helpWord === "aide") state.locale = "fr";
    return checked("help", [fromTemplate("messaging.help", state.locale, {})]);
  };
  if (limit !== undefined) {
    if (
      HELP_WORDS.has(helpWord) &&
      isDue(deps.replies.help, deps.keyBase, now, HELP_PAST_LIMIT_EVERY_MS)
    ) {
      return { ...help(), helpPastLimit: true };
    }
    // Dovo does not read this message, and it may be a change or a no: the summary it was about can
    // no longer be approved, so a later "ok" never places the order as it was before. Nor after
    // anything written to a person, a yes or a photo included (D-246).
    if (withPerson() || (message !== undefined && !yes)) delete state.pending;
    // The exact words above miss plain ones ("there's a fire"), which the model would understand.
    const mentioned = mentionedHazard(text);
    if (mentioned !== undefined && safetyDue(deps.replies, deps.keyBase, now)) {
      return checked("emergency", [
        fromTemplate("emergency.safety_first", locale, { hazard: mentioned }),
      ]);
    }
    return { ...checked("reply_limit", []), limit };
  }
  const secret = redactionReply(inbound.redactions);
  if (secret !== undefined) {
    const reply = await secretWithLink(secret, (await account()).profile, deps, locale);
    return checked("secret", [reply]);
  }
  if (HELP_WORDS.has(helpWord)) return help();
  // A new person on the number is noticed before a handoff can mute them (D-135 item 3).
  if (state.handoff && state.userId !== undefined) await account();
  if (state.handoff) {
    const endHandoff = (reason: HandoffEnd) => {
      if (state.handoffUserId !== undefined) {
        facts.handoffEnded = { userId: state.handoffUserId, reason };
      }
      state.handoff = false;
      delete state.handoffSince;
      delete state.handoffUserId;
    };
    // The customer asks for Dovo back (D-150): the handoff ends and our code says so, no model.
    const back = inbound.type === "text" ? asksForDovo(text) : undefined;
    if (back !== undefined) {
      if (back !== "either") state.locale = back;
      endHandoff("user_ended");
      return done("handoff_ended", [fromTemplate("handoff.ended", state.locale, {})]);
    }
    if (withPerson()) {
      // Written to the person: a change, a no, or a yes to something they asked. A summary shown
      // before it can no longer be approved, as past the limit above (D-246).
      delete state.pending;
      // An offer texted meanwhile is still answered (D-250), by its button or by words that name its
      // order. The person reads everything else: "yes cancel it" may answer their own question,
      // which is not seen here.
      const out = await answered();
      if (out !== undefined) return checked("offer_answered", out.outgoing, out.note, out.refId);
      if (toOffer.kind === "repeated") return checked("offer_repeated", []);
      return checked("handoff_active", []);
    }
    // No staff reply ended it in time: the agent answers again (handoff.ended, timed_out).
    endHandoff("timed_out");
  }
  if (message === undefined) {
    // Photos need a vision model (none approved) and go to a person (D-078 rule 8), not built yet.
    return done("unsupported", [generic()]);
  }

  let modelCalls = 0;
  const ctx: ToolContext = {
    state,
    services: deps.services,
    now,
    correlationId: deps.correlationId,
    keyBase: deps.keyBase,
    bookings: deps.bookings,
    message,
    outgoing: [],
    routes: facts.routes,
    log: deps.log,
    classify: async (summaryText, customerMessage) => {
      // The turn's 4 model calls are the classifier's too. None left: no verdict, so nothing is
      // approved (src/consent.ts `checkConsent`).
      if (modelCalls >= MAX_MODEL_CALLS) return undefined;
      modelCalls += 1;
      const out = await deps.relay(
        {
          phoneE164: deps.phoneE164,
          verified: isVerified(await ctx.profile()),
          messages: classifierMessages(summaryText, customerMessage),
          toolChoice: "none",
          idempotencyKey: deps.keyBase,
        },
        deps.correlationId,
      );
      return out.kind === "ok" ? parseVerdict(out.content) : undefined;
    },
    profile: async () => (await account()).profile,
  };

  // A new number (its pending user at step NEW): our code introduces Dovo (an AI assistant) and
  // asks for the first missing step, once per conversation (a retried turn or a first message that
  // was a hidden secret still gets it); the request, if any, stays in the history.
  const opening = (await account()).profile;
  if (
    state.welcomed !== true &&
    opening !== undefined &&
    opening.verifiedAt === undefined &&
    opening.onboardingStep === "NEW"
  ) {
    state.welcomed = true;
    commitHistory(state, [...state.history, customerTurn(text || "(tapped a button)")], now);
    return done("onboarding", [fromTemplate("onboarding.welcome", locale, {})]);
  }

  // 2a. A cancellation whose full refund our code showed: its button or a confirming word only,
  //     in the very next message, within 30 minutes (D-075). Anything else closes it.
  //     (`offer` is read again: a new person on the number has none.)
  if (offer !== undefined && cancelApproved(offer, message, now)) {
    const out = await cancelConfirmed(offer, ctx).catch((error: unknown) => {
      deps.log.warn("cancel_failed", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
      return undefined;
    });
    commitHistory(state, [...state.history, customerTurn(text || "(tapped Cancel order)")], now);
    return done("cancel_fast_path", out ?? [generic()]);
  }

  // 2b. An approval the code can read alone: the summary's own button or an obvious word.
  let fastStep: RelayMessage[] | undefined;
  if (state.pending !== undefined) {
    const decision = decideConsent({
      pending: state.pending,
      message,
      latestCustomerSeq: seq,
      now: ctx.now,
    });
    if (decision.result === "approved") {
      const { draft, refType } = state.pending;
      const draftId = state.handles[draft] ?? "";
      // order-booking failing (CONFLICT, UNAVAILABLE, a bad answer) is error.generic, never silence.
      const result = await confirm(refType, draftId, ctx).catch((error: unknown) => {
        deps.log.warn("confirm_failed", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return { result: { ok: false, error: "failed" }, endTurn: false };
      });
      // The history keeps the confirm call and its result as the model path does, so a later
      // turn knows the summary was approved and what came of it (staging 2026-12-05: with only
      // "Yes" kept, the model asked for approval again after the order was delivered).
      const name = refType === "order" ? "confirm_order" : "confirm_booking";
      const callId = `fast_${String(seq)}`;
      fastStep = [
        customerTurn(text || "(tapped the button)"),
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: { name, arguments: JSON.stringify({ draftId: draft }) },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: callId,
          content: untrusted(`tool:${name}`, JSON.stringify(result.result)),
        },
      ];
      // Kept even if the model below fails, so the next turn knows what came of the yes.
      commitHistory(state, [...state.history, ...fastStep], now);
      // The summary was dropped (D-152: it changed, or its draft is past it; or it can't go ahead
      // as it was: the time taken, the store or pro closed, an item gone): the model goes on from
      // the result in this turn, offering a new draft whose summary needs a new approval.
      // (ctx.state is `state`, read again: the confirm may have dropped the summary.)
      if (result.endTurn === true || ctx.state.pending !== undefined) {
        return done("consent_fast_path", result.endTurn === true ? ctx.outgoing : [generic()]);
      }
    }
  }

  // 2c. An open "no courier" offer (src/offers.ts): its answer, or its question once more.
  let said = text || "(tapped a button)";
  const keep = (note: string) => {
    commitHistory(state, [...state.history, customerTurn(`${said}${note}`)], now);
  };
  const taken = await answered();
  if (taken !== undefined) {
    keep(taken.note);
    return done("offer_answered", taken.outgoing, 0, taken.refId);
  }
  if (toOffer.kind === "repeated") {
    keep(" (already done)");
    return done("offer_repeated", []);
  }
  if (toOffer.kind === "ask" && state.offers?.includes(toOffer.offer) === true) {
    const { offer: about } = toOffer;
    const still = await stillOffered(deps.services.orders, about, deps.correlationId);
    if (still === "open") {
      const question = askAgain(about, locale, seq, now);
      keep(` (we asked again: pick up order ${about.ref}, or cancel it)`);
      return done("offer_asked_again", [question], 0, about.refId);
    }
    if (still === "over") closeOffer(state, about.refId);
  }
  // A button of an offer that is over is not a word about anything else: our own words, its order.
  if (toOffer.kind === "closed") said = tappedLate(toOffer.choice, toOffer.ref);
  if (toOffer.kind === "answer" && inbound.buttonId !== undefined) {
    said = tappedLate(toOffer.choice, toOffer.offer.ref);
  }

  // 3–5. The model.
  const history: RelayMessage[] =
    fastStep === undefined ? [...state.history, customerTurn(said)] : [...state.history];
  const allowTexts = history.filter((m) => m.role === "user").map((m) => m.content);
  // This turn's tool results count, as the model path's own (below).
  const fastResult = fastStep?.at(-1)?.content;
  if (typeof fastResult === "string") allowTexts.push(fastResult);
  let toolCalls = 0;
  let regenerated = false;
  let note: RelayMessage | undefined;
  const profile = await ctx.profile();
  const firstName = profile?.firstName;
  const verified = isVerified(profile);
  const accountNote: AccountNote =
    profile === undefined
      ? { kind: "unknown" }
      : verified
        ? { kind: "ready" }
        : {
            kind: "signing_up",
            step: profile.onboardingStep,
            hasName: profile.firstName !== undefined,
          };

  while (modelCalls < MAX_MODEL_CALLS) {
    modelCalls += 1;
    // Read at each call: a tool this turn may have sent a summary or a link.
    const pending = state.pending;
    const latest = state.refs?.at(-1);
    const messages = buildMessages(
      locale,
      note === undefined ? history : [...history, note],
      firstName,
      accountNote,
      {
        waiting:
          // A summary waiting for a first name (D-129) is asked for the name, not approval.
          pending !== undefined &&
          pending.needsName !== true &&
          now - pending.shownAt < SUMMARY_TTL_MS
            ? pending.refType
            : undefined,
        latest: latest === undefined ? undefined : { refType: latest.refType, ref: latest.ref },
      },
      deps.bookings,
    );
    const out = await deps.relay(
      {
        phoneE164: deps.phoneE164,
        verified,
        messages,
        tools: relayTools(deps.bookings),
        toolChoice: "auto",
        // One key for every model call of this customer turn (and its queue retries): the relay
        // counts a repeat of the number's last key as the same turn (relayModel contract).
        idempotencyKey: deps.keyBase,
      },
      deps.correlationId,
    );
    if (out.kind === "refused") {
      deps.log.info("relay_refused", { reason: out.reason });
      // The model failed on every try (D-078 rule 8), or the kill switch or a budget: the fixed
      // reply, no model text (D-075, D-078 rule 2).
      return done(
        out.reason === "model_failed" ? "model_failed" : "fixed_reply",
        [generic()],
        modelCalls,
      );
    }
    if (out.kind === "failed") return done("model_failed", [generic()], modelCalls);
    facts.model = out.model;
    facts.promptTokens += out.usage.promptTokens;
    facts.completionTokens += out.usage.completionTokens;

    const calls = out.toolCalls ?? [];
    if (calls.length > 0) {
      history.push({ role: "assistant", content: out.content, tool_calls: calls });
      let endTurn = false;
      for (const call of calls) {
        toolCalls += 1;
        const result =
          toolCalls > MAX_TOOL_CALLS
            ? { result: { ok: false, error: "tool_limit" } }
            : await runTool(call.function.name, call.function.arguments, ctx);
        facts.tools.push({
          // Only our own tool names are logged: a made-up name is model text.
          name: (PHASE1_TOOLS as readonly string[]).includes(call.function.name)
            ? call.function.name
            : "unknown",
          outcome: outcomeOf(result.result),
        });
        if (result.handoff !== undefined) facts.handoff = result.handoff;
        const content = untrusted(`tool:${call.function.name}`, JSON.stringify(result.result));
        allowTexts.push(content);
        history.push({ role: "tool", tool_call_id: call.id, content });
        if (result.endTurn === true) endTurn = true;
      }
      if (endTurn) {
        commitHistory(state, history, now);
        return done("tool_template", ctx.outgoing, modelCalls);
      }
      continue;
    }

    const reply = (out.content ?? "").trim();
    const verdict = filterReply(reply, {
      allow: allowSetFrom(allowTexts),
      ourNumber: deps.ourNumber,
    });
    if (verdict.ok && reply !== "") {
      history.push({ role: "assistant", content: reply });
      commitHistory(state, history, now);
      return done(
        "model",
        [...ctx.outgoing, { text: reply.slice(0, 1_600), source: "model" }],
        modelCalls,
      );
    }
    deps.log.warn("reply_filter_blocked", { kinds: verdict.ok ? ["empty"] : verdict.blocked });
    facts.blocks.push(...(verdict.ok ? ["empty"] : verdict.blocked));
    if (regenerated) break;
    regenerated = true;
    note = {
      role: "system",
      content: `Your last reply was not sent because it contained: ${(verdict.ok ? ["no text"] : verdict.blocked).join(", ")}. Write it again without that.`,
    };
  }
  commitHistory(state, history, now);
  return done(regenerated ? "filter_blocked" : "model_failed", [generic()], modelCalls);
}

/** A message without words, in our own (the kinds messaging-gateway may send). */
const NO_WORDS: Record<Inbound["type"], string> = {
  text: "",
  button: "(tapped a button)",
  list: "(chose from a list)",
  location: "(sent a location)",
  media: "(sent a photo or a file)",
  flow: "(filled in a form)",
};

/** What a person on our team reads for a message: its words, and that a photo came with them. */
function wordsOf({ type, textRedacted: text }: Inbound): string {
  return type === "media" ? `${NO_WORDS.media} ${text}`.trimEnd() : text || NO_WORDS[type];
}

/** What the model reads for a tap on a "no courier" button after that offer closed. */
const tappedLate = (choice: OfferChoice, ref: string) =>
  `(tapped "${choice === "pickup" ? "Pick it up" : "Cancel order"}" for order ${ref}: that offer is no longer open)`;

/** The customer's message as the consent guards read it; nothing for a photo, a place or a form. */
function messageOf(inbound: Inbound, seq: number): IncomingMessage | undefined {
  if (inbound.type !== "text" && inbound.type !== "button") return undefined;
  return inbound.type === "button" && inbound.buttonId !== undefined
    ? { from: "customer", seq, kind: "button", id: inbound.buttonId }
    : { from: "customer", seq, kind: "text", text: inbound.textRedacted };
}

/** The message approves a cancellation whose full refund our code showed (step 2a). */
function cancelApproved(
  offer: PendingCancel | undefined,
  message: IncomingMessage,
  now: number,
): boolean {
  // Nothing (an update, another reply) was sent between the offer and this message.
  if (offer === undefined || message.seq !== offer.seq + 1) return false;
  if (now - offer.shownAt >= SUMMARY_TTL_MS || offer.refundCents !== offer.paidCents) return false;
  if (message.kind === "button") return message.id === `cancel:${offer.ref}`;
  return (
    cancelDecision({
      text: message.text,
      channel: "sms",
      refundCents: offer.refundCents,
      paidCents: offer.paidCents,
    }).kind === "approved"
  );
}

/** A tool's outcome as a code for the log: "ok" or its error code, never a value. */
function outcomeOf(result: Record<string, unknown>): string {
  if (result["ok"] === true) return "ok";
  const error = result["error"];
  return typeof error === "string" && /^[a-z_]{1,40}$/.test(error) ? error : "failed";
}

/** The relay's verified budget only for an active, verified account (as the tools' guard). */
const isVerified = (profile: UserProfile | undefined) =>
  profile?.verifiedAt !== undefined && profile.status === "active";

interface Account {
  profile?: UserProfile;
  /** The pending user was created by this turn: a new number. */
  created: boolean;
}

/** getByPhone; an unknown number gets its pending user (§10). Unreachable → no profile. */
async function loadAccount(deps: TurnDeps, locale: Locale): Promise<Account> {
  const user = deps.services.user;
  if (user === undefined) return { created: false };
  const meta = { correlationId: deps.correlationId };
  try {
    const profile = await user.getByPhone({ phoneE164: deps.phoneE164 }, meta);
    return profile.status === "closed" ? { created: false } : { profile, created: false };
  } catch (error) {
    if (!(error instanceof RpcError) || error.code !== "NOT_FOUND") {
      deps.log.warn("profile_unavailable", {
        code: error instanceof RpcError ? error.code : "unexpected",
      });
      return { created: false };
    }
  }
  try {
    const out = await user.createPending(
      { phoneE164: deps.phoneE164, language: locale, idempotencyKey: `${deps.keyBase}:pending` },
      meta,
    );
    // Closing an account frees its number (user-service), so a closed person who texts again gets
    // a fresh NEW account here (D-135 item 2); a closed answer is still never used as a profile.
    if (out.user.status === "closed") return { created: false };
    return { profile: out.user, created: out.created };
  } catch (error) {
    deps.log.warn("pending_user_failed", {
      code: error instanceof RpcError ? error.code : "unexpected",
    });
    return { created: false };
  }
}

/**
 * A hidden PIN with a link to change it: `pin_reset` for an account with a PIN, or the `setup` link
 * for someone who never set one (D-130 item 1). Any failure keeps the reply without a link.
 */
async function secretWithLink(
  secret: { key: TemplateKey; vars: Record<string, unknown> },
  profile: UserProfile | undefined,
  deps: TurnDeps,
  locale: Locale,
): Promise<Outgoing> {
  const plain = fromTemplate(secret.key, locale, secret.vars);
  const auth = deps.services.auth;
  if (secret.key !== "secret.exposed_warning" || secret.vars["kind"] !== "pin") return plain;
  if (profile === undefined || auth === undefined) return plain;
  const hasPin = profile.verifiedAt !== undefined;
  try {
    const link = await auth.createSecureLink(
      {
        purpose: hasPin ? "pin_reset" : "setup",
        userId: profile.userId,
        idempotencyKey: `${deps.keyBase}:secret_link`,
      },
      { correlationId: deps.correlationId },
    );
    return hasPin
      ? fromTemplate("secret.exposed_warning", locale, { kind: "pin", resetUrl: link.url })
      : fromTemplate("secret.reminder", locale, { setupUrl: link.url });
  } catch (error) {
    deps.log.warn("secret_link_failed", {
      code: error instanceof RpcError ? error.code : "unexpected",
    });
    return plain;
  }
}
