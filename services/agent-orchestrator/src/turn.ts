import type { Locale } from "@heydovo/contracts";
import { decideConsent } from "@heydovo/sdk";
import type { IncomingMessage } from "@heydovo/sdk";

import { classifierMessages, parseVerdict } from "./consent";
import type { Logger } from "./lib/logger";
import { fromTemplate } from "./messages";
import type { Outgoing } from "./messages";
import { detectLocale, emergencyHazard, redactionReply } from "./prechecks";
import { buildMessages, customerTurn, untrusted } from "./prompt";
import { allowSetFrom, filterReply } from "./reply-filter";
import type { Relay, Services } from "./services";
import { trimHistory } from "./state";
import type { ConversationState } from "./state";
import { confirm, relayTools, runTool } from "./tools";
import type { ToolContext } from "./tools";
import type { RedactionKind, RelayMessage, UserProfile } from "./types";

/**
 * One customer turn (this folder's CLAUDE.md, "Flow per inbound message"), in this order:
 * 1. the checks that need no model: emergency words, the `secret.*` templates, a human takeover;
 * 2. a summary approved by its button or an obvious word: our code texts the link, no model;
 * 3. the model through the relay; a refusal (the kill switch, a budget) gets the fixed reply and
 *    a failure `error.generic` (D-075, D-078 rule 8), with no model text;
 * 4. tool calls through the registry (at most 12 a turn, 4 model calls);
 * 5. the reply filter on model text: one regeneration, then `error.generic` (§23).
 */

export interface Inbound {
  providerMessageId: string;
  type: "text" | "button" | "list" | "location" | "media" | "flow";
  textRedacted: string;
  redactions: readonly RedactionKind[];
  buttonId?: string;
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
}

export interface TurnOutcome {
  outgoing: Outgoing[];
  /** What decided the turn, for the log and the tests: never text. */
  path:
    | "emergency"
    | "secret"
    | "handoff_active"
    | "unsupported"
    | "consent_fast_path"
    | "fixed_reply"
    | "model_failed"
    | "model"
    | "tool_template"
    | "filter_blocked";
  modelCalls: number;
}

const MAX_MODEL_CALLS = 4;
const MAX_TOOL_CALLS = 12;

export async function runTurn(
  state: ConversationState,
  inbound: Inbound,
  deps: TurnDeps,
): Promise<TurnOutcome> {
  state.seq += 1;
  const seq = state.seq;
  const text = inbound.textRedacted;
  if (text !== "") state.locale = detectLocale(text, state.locale);
  const locale: Locale = state.locale;
  const done = (path: TurnOutcome["path"], outgoing: Outgoing[], modelCalls = 0): TurnOutcome => {
    state.seq += outgoing.length;
    return { outgoing, path, modelCalls };
  };
  const generic = () => fromTemplate("error.generic", locale, {});

  // 1. No model: an emergency, then a hidden secret, then a person in charge.
  const hazard = emergencyHazard(text);
  if (hazard !== undefined) {
    return done("emergency", [fromTemplate("emergency.safety_first", locale, { hazard })]);
  }
  const secret = redactionReply(inbound.redactions);
  if (secret !== undefined) return done("secret", [fromTemplate(secret.key, locale, secret.vars)]);
  if (state.handoff) return done("handoff_active", []);
  if (inbound.type !== "text" && inbound.type !== "button") {
    // Photos need a vision model (none approved) and go to a person (D-078 rule 8), not built yet.
    return done("unsupported", [generic()]);
  }

  const message: IncomingMessage =
    inbound.type === "button" && inbound.buttonId !== undefined
      ? { from: "customer", seq, kind: "button", id: inbound.buttonId }
      : { from: "customer", seq, kind: "text", text };
  let modelCalls = 0;
  let cachedProfile: Promise<UserProfile | undefined> | undefined;
  const ctx: ToolContext = {
    state,
    services: deps.services,
    now: deps.now(),
    correlationId: deps.correlationId,
    keyBase: deps.keyBase,
    message,
    outgoing: [],
    log: deps.log,
    classify: async (summaryText, customerMessage) => {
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
    profile: () => {
      cachedProfile ??= loadProfile(deps);
      return cachedProfile;
    },
  };

  // 2. An approval the code can read alone: the summary's own button or an obvious word.
  if (state.pending !== undefined) {
    const decision = decideConsent({
      pending: state.pending,
      message,
      latestCustomerSeq: seq,
      now: ctx.now,
    });
    if (decision.result === "approved") {
      const draftId = state.handles[state.pending.draft] ?? "";
      // order-booking failing (CONFLICT, UNAVAILABLE, a bad answer) is error.generic, never silence.
      const result = await confirm(state.pending.refType, draftId, ctx).catch((error: unknown) => {
        deps.log.warn("confirm_failed", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return { result: {}, endTurn: false };
      });
      state.history = trimHistory([...state.history, customerTurn(text || "(tapped the button)")]);
      return done("consent_fast_path", result.endTurn === true ? ctx.outgoing : [generic()]);
    }
  }

  // 3–5. The model.
  const history: RelayMessage[] = [...state.history, customerTurn(text || "(tapped a button)")];
  const allowTexts = history.filter((m) => m.role === "user").map((m) => m.content);
  let toolCalls = 0;
  let regenerated = false;
  let note: RelayMessage | undefined;
  const firstName = (await ctx.profile())?.firstName;
  const verified = isVerified(await ctx.profile());

  while (modelCalls < MAX_MODEL_CALLS) {
    modelCalls += 1;
    const messages = buildMessages(
      locale,
      note === undefined ? history : [...history, note],
      firstName,
    );
    const out = await deps.relay(
      {
        phoneE164: deps.phoneE164,
        verified,
        messages,
        tools: relayTools(),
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
        const content = untrusted(`tool:${call.function.name}`, JSON.stringify(result.result));
        allowTexts.push(content);
        history.push({ role: "tool", tool_call_id: call.id, content });
        if (result.endTurn === true) endTurn = true;
      }
      if (endTurn) {
        state.history = trimHistory(history);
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
      state.history = trimHistory(history);
      return done(
        "model",
        [...ctx.outgoing, { text: reply.slice(0, 1_600), source: "model" }],
        modelCalls,
      );
    }
    deps.log.warn("reply_filter_blocked", { kinds: verdict.ok ? ["empty"] : verdict.blocked });
    if (regenerated) break;
    regenerated = true;
    note = {
      role: "system",
      content: `Your last reply was not sent because it contained: ${(verdict.ok ? ["no text"] : verdict.blocked).join(", ")}. Write it again without that.`,
    };
  }
  state.history = trimHistory(history);
  return done(regenerated ? "filter_blocked" : "model_failed", [generic()], modelCalls);
}

/** The relay's verified budget only for an active, verified account (as the tools' guard). */
const isVerified = (profile: UserProfile | undefined) =>
  profile?.verifiedAt !== undefined && profile.status === "active";

async function loadProfile(deps: TurnDeps): Promise<UserProfile | undefined> {
  if (deps.services.user === undefined) return undefined;
  try {
    return await deps.services.user.getByPhone(
      { phoneE164: deps.phoneE164 },
      { correlationId: deps.correlationId },
    );
  } catch {
    return undefined;
  }
}
