import { SummaryHash } from "@heydovo/contracts";
import { z } from "zod";

import { hasRedaction, normalize } from "./text";

/**
 * The consent check before any charge (docs/CONVERSATION.md §3, D-041). Pure functions, no I/O,
 * the time passed in. agent-orchestrator runs the isolated classifier; everything else is here, so
 * agent-orchestrator and mcp-connector-service apply the same rules.
 *
 * 1. Preconditions: a summary for this exact draft was sent in this conversation, shown under 30
 *    minutes ago, and the message is the customer's own latest one, sent after the summary.
 * 2. Fast path: the `confirm:<summaryHash>` button for the current summary, or a whole message that
 *    is exactly an obvious approval word. Never "yes but make it 3".
 * 3. Otherwise the classifier's verdict, which sees only the summary text and that message.
 * 4. The PIN or Stripe checkout always follows, so a wrong read can never spend money.
 * The classifier is only for approving a summary: a cancellation or an over-cap choice uses the
 * fast path alone (D-046), see `cancel.ts` and `overcap.ts`.
 */

export const SUMMARY_TTL_MS = 30 * 60 * 1_000;

/** A whole message that is exactly one of these (after normalising) is an obvious approval. */
export const APPROVAL_WORDS: readonly string[] = [
  // English
  "yes",
  "y",
  "yep",
  "yup",
  "yeah",
  "yea",
  "ya",
  "yes please",
  "yes pls",
  "ok",
  "okay",
  "okey",
  "ok go",
  "go",
  "go ahead",
  "go for it",
  "sure",
  "confirm",
  "confirmed",
  "i confirm",
  "place it",
  "place the order",
  "order it",
  "ok order it",
  "book it",
  "do it",
  "sounds good",
  "perfect",
  "approved",
  // French [CONFIRM with a native speaker, FRENCH_COPY]
  "oui",
  "ouais",
  "ouai",
  "oui svp",
  "oui s'il vous plait",
  "oui merci",
  "d'accord",
  "dac",
  "ok d'accord",
  "vas y",
  "allez y",
  "c'est bon",
  "confirmer",
  "je confirme",
  "confirme",
  "parfait",
  "commande",
  "reserve",
];

/** Emoji that mean yes on their own. */
const APPROVAL_EMOJI: readonly string[] = ["👍", "👌", "✅"];

/**
 * True only for a whole message that is an obvious approval. A digit, a question mark or a hidden
 * secret disqualifies it: "yes 2", "ok?", "yes [REDACTED]" all go to the classifier (or are asked).
 */
export function isObviousApproval(text: string): boolean {
  return matchesWholly(text, APPROVAL_WORDS, { emoji: true });
}

/**
 * True when the whole message is one of `phrases` (after normalising) or only approval emoji.
 * Only letters, spaces and harmless punctuation (. , ! ' ’ -) may appear: a digit, a question mark
 * of any script, a "no" emoji or any other symbol disqualifies it, so "yes 👎", "ok؟" or "yes 2"
 * never pass.
 */
export function matchesWholly(
  text: string,
  phrases: readonly string[],
  options: { emoji?: boolean } = {},
): boolean {
  const trimmed = text.normalize("NFKC").trim();
  if (trimmed.length === 0 || trimmed.length > 40 || hasRedaction(trimmed)) return false;
  const bare = trimmed.replace(/[\s\uFE0F]+/gu, "");
  // Approval emoji count only for approving a summary (the PIN follows), never for a choice.
  if (
    options.emoji === true &&
    APPROVAL_EMOJI.some((emoji) => bare !== "" && bare.split(emoji).join("") === "")
  ) {
    return true;
  }
  if (!/^[\p{L}\s'\u2019.,!-]+$/u.test(trimmed)) return false;
  return phrases.includes(normalize(trimmed));
}

/** Button ids on summaries (services/messaging-gateway/CLAUDE.md). */
export type SummaryButton =
  | { kind: "confirm"; summaryHash: string }
  | { kind: "change"; draftRef: string }
  | { kind: "cancel"; draftRef: string };

export function parseSummaryButton(id: string): SummaryButton | undefined {
  const confirm = /^confirm:([a-f0-9]{64})$/.exec(id);
  if (confirm?.[1] !== undefined && SummaryHash.safeParse(confirm[1]).success) {
    return { kind: "confirm", summaryHash: confirm[1] };
  }
  const other = /^(change|cancel):([A-Z][0-9]{4,6})$/.exec(id);
  if (other?.[1] !== undefined && other[2] !== undefined) {
    return { kind: other[1] as "change" | "cancel", draftRef: other[2] };
  }
  return undefined;
}

/** The isolated classifier's answer (structured output, agent-orchestrator). */
export const ConsentVerdict = z.strictObject({
  verdict: z.enum(["approve", "change", "decline", "question", "unclear"]),
  confidence: z.number().min(0).max(1),
});
export type ConsentVerdict = z.infer<typeof ConsentVerdict>;

/** Everything the classifier may see. Nothing else: no tool output, vendor text or history. */
export interface ConsentClassifierInput {
  readonly summaryText: string;
  readonly customerMessage: string;
}

export interface PendingSummary {
  summaryHash: string;
  /** When the summary was sent (ms). */
  shownAt: number;
  /** The conversation's message sequence number of the summary. */
  seq: number;
}

/** A message in the conversation. `from` is set by code from the verified sender, never by a model. */
export type IncomingMessage =
  | { from: "customer" | "vendor" | "tool" | "system"; seq: number; kind: "text"; text: string }
  | { from: "customer" | "vendor" | "tool" | "system"; seq: number; kind: "button"; id: string };

export type PreconditionFailure =
  "invalid" | "no_summary" | "expired" | "not_customer" | "not_after_summary" | "not_latest";

export function checkPreconditions(input: {
  pending: PendingSummary | undefined;
  message: IncomingMessage;
  /** The sequence number of the customer's latest message in the conversation. */
  latestCustomerSeq: number;
  now: number;
}): PreconditionFailure | undefined {
  const { pending, message } = input;
  if (pending === undefined) return "no_summary";
  // Sequence numbers must be whole numbers: a missing one never lets a message through.
  if (
    !Number.isInteger(pending.seq) ||
    !Number.isInteger(message.seq) ||
    !Number.isInteger(input.latestCustomerSeq)
  ) {
    return "invalid";
  }
  // A missing or invalid time is treated as expired: nothing fails open.
  if (
    !Number.isFinite(input.now) ||
    !Number.isFinite(pending.shownAt) ||
    input.now - pending.shownAt >= SUMMARY_TTL_MS ||
    input.now < pending.shownAt
  ) {
    return "expired";
  }
  if (message.from !== "customer") return "not_customer";
  if (message.seq <= pending.seq) return "not_after_summary";
  if (message.seq !== input.latestCustomerSeq) return "not_latest";
  return undefined;
}

export type FastPath = "approve" | "stale_button" | "change_button" | "cancel_button" | "none";

/** What the message says without a model. A button for an older summary is never an approval. */
export function fastPath(message: IncomingMessage, pending: PendingSummary): FastPath {
  if (message.kind === "button") {
    const button = parseSummaryButton(message.id);
    if (button?.kind === "confirm") {
      return button.summaryHash === pending.summaryHash ? "approve" : "stale_button";
    }
    if (button?.kind === "change") return "change_button";
    if (button?.kind === "cancel") return "cancel_button";
    return "none";
  }
  return isObviousApproval(message.text) ? "approve" : "none";
}

/** How sure the classifier must be before its "approve" counts (agent-orchestrator config). */
export const DEFAULT_APPROVE_CONFIDENCE = 0.85;

export type ConsentDecision =
  | { result: "approved"; by: "button" | "word" | "classifier" }
  | { result: "refused"; reason: PreconditionFailure | "stale_button" }
  | { result: "ask" }
  | { result: "change" | "decline" | "question" }
  | { result: "classify" };

/**
 * The decision, in code. With no verdict yet and no fast path, the answer is "classify": run the
 * isolated classifier and call again with its verdict. Anything unparsable, unknown or not sure
 * enough is "ask" (Dovo asks naturally); nothing fails open.
 */
export function decideConsent(input: {
  pending: PendingSummary | undefined;
  message: IncomingMessage;
  latestCustomerSeq: number;
  now: number;
  verdict?: unknown;
  approveConfidence?: number;
}): ConsentDecision {
  const failure = checkPreconditions(input);
  if (failure !== undefined || input.pending === undefined) {
    return { result: "refused", reason: failure ?? "no_summary" };
  }
  const path = fastPath(input.message, input.pending);
  if (path === "approve") {
    return { result: "approved", by: input.message.kind === "button" ? "button" : "word" };
  }
  if (path === "stale_button") return { result: "refused", reason: "stale_button" };
  if (path === "change_button") return { result: "change" };
  if (path === "cancel_button") return { result: "decline" };
  if (input.message.kind === "button") return { result: "ask" };
  if (input.verdict === undefined) return { result: "classify" };

  const parsed = ConsentVerdict.safeParse(input.verdict);
  if (!parsed.success) return { result: "ask" };
  const { verdict, confidence } = parsed.data;
  if (verdict === "approve") {
    return confidence >= (input.approveConfidence ?? DEFAULT_APPROVE_CONFIDENCE)
      ? { result: "approved", by: "classifier" }
      : { result: "ask" };
  }
  if (verdict === "unclear") return { result: "ask" };
  return { result: verdict };
}
