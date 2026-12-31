import type { Locale } from "@heydovo/contracts";
import type { OpenOffer } from "./offers";
import type { RelayMessage } from "./types";

/**
 * What one ConversationDO keeps (this folder's CLAUDE.md, "Owns"). No security state (§17), no
 * phone number (the DO's own key), no link, no code. Ids reach the model only as handles.
 */

/** A summary our code sent: the confirmation guard's anchor (docs/CONVERSATION.md §3). */
export interface PendingSummary {
  refType: "order" | "booking";
  /** The draft's handle (`draft_1`), mapped to its id in `handles`. */
  draft: string;
  /** The draft's ref (D4821), from order-booking's draft: the route for its status updates. */
  ref?: string;
  summaryHash: string;
  /** When our code sent the summary (ms). */
  shownAt: number;
  /** The conversation sequence number of the summary. */
  seq: number;
  /** The summary as sent, plain text: all the consent classifier may see. */
  summaryText: string;
  totalCents: number;
  /** order-booking answered FIRST_NAME_REQUIRED (D-129): the name is asked, then this summary again. */
  needsName?: boolean;
  /** An order's store location, for the address in its "ready for pickup" text (D-250). */
  locationId?: string;
  /** A booking's service and the customer's time zone, for its `booking.confirmed` text. */
  booking?: { service: string; zone: string };
  /**
   * The draft tool call that made this summary, its arguments as the model gave them (handles,
   * never ids): our code makes the same draft again when the summary changes under a yes (D-152).
   */
  redraft?: { tool: "create_order_draft" | "create_booking_draft"; args: string };
}

/** An order or booking whose secure link our code texted: `track`'s latest, and its updates' facts. */
export interface RefNote {
  refId: string;
  refType: "order" | "booking";
  ref: string;
  locationId?: string;
  service?: string;
  zone?: string;
}

/** A refund amount our code showed for a cancellation (docs/ALGORITHMS.md §14; D-075). */
export interface PendingCancel {
  ref: string;
  refId: string;
  refundCents: number;
  paidCents: number;
  shownAt: number;
  seq: number;
}

export interface ConversationState {
  /** Increases by one for every message in or out. */
  seq: number;
  locale: Locale;
  /**
   * Recent model-visible history (no system message): masked, scrubbed, untrusted parts wrapped.
   * What the customer wrote while a person had the conversation is in it, in order, for that person
   * to read; to the model it is only background (src/prompt.ts `staffTurn`, D-246).
   */
  history: RelayMessage[];
  /** When each history message was added (ms), for the 12-month retention (§22). */
  historyAt?: number[];
  pending?: PendingSummary;
  pendingCancel?: PendingCancel;
  /** "No courier" offers still open, oldest first, until their `replyBy` (src/offers.ts, D-250). */
  offers?: OpenOffer[];
  /** The latest orders and bookings whose link our code texted, newest last (at most 10). */
  refs?: RefNote[];
  /** handle → id, and the reverse, so the model never sees an id. */
  handles: Record<string, string>;
  /** Product id → its price and store from the latest search: a quote's order value (D-128). */
  prices?: Record<string, { priceCents: number; locationId: string; vendorId: string }>;
  /** A person has taken over: no model, no reply from Dovo; what the customer writes is kept. */
  handoff: boolean;
  /** When the handoff started (ms), and for which user: the timeout ends it (src/turn.ts). */
  handoffSince?: number;
  handoffUserId?: string;
  /** The person this conversation is with (user-service's id), to notice a new owner (D-135). */
  userId?: string;
  /** The latest search_services asked for an emergency: booking one of its services soon is one too. */
  emergency?: { serviceIds: string[]; until: number };
  /** Our code sent `onboarding.welcome` (once per conversation, §10). */
  welcomed?: boolean;
  /** The provider message ids already handled, so a redelivered event is a no-op. */
  recent: string[];
}

export const newState = (): ConversationState => ({
  seq: 0,
  locale: "en",
  history: [],
  handles: {},
  handoff: false,
  recent: [],
});

/**
 * The number now belongs to someone else (D-135 item 3): nothing of the earlier person's
 * conversation carries over (history, summary, cancel offer, handles, handoff, welcome).
 */
export function startFresh(state: ConversationState, userId: string): void {
  const keep = { seq: state.seq, locale: state.locale, recent: state.recent };
  for (const key of Object.keys(state)) Reflect.deleteProperty(state, key);
  Object.assign(state, newState(), keep, { userId });
}

const MAX_HANDLES = 300;

/** The handle for an id (`store_1`, `item_4`), the same one each time in this conversation. */
export function handleFor(state: ConversationState, prefix: string, id: string): string {
  for (const [handle, value] of Object.entries(state.handles)) {
    if (value === id && handle.startsWith(`${prefix}_`)) return handle;
  }
  let n = 1;
  while (state.handles[`${prefix}_${String(n)}`] !== undefined) n++;
  const handle = `${prefix}_${String(n)}`;
  const entries = Object.entries(state.handles);
  if (entries.length >= MAX_HANDLES) {
    state.handles = Object.fromEntries(entries.slice(entries.length - MAX_HANDLES + 1));
  }
  state.handles[handle] = id;
  return handle;
}

/** The id behind a handle the model gave, only if it has that exact prefix. */
export function idFor(
  state: ConversationState,
  prefix: string,
  handle: unknown,
): string | undefined {
  if (typeof handle !== "string" || !handle.startsWith(`${prefix}_`)) return undefined;
  return Object.hasOwn(state.handles, handle) ? state.handles[handle] : undefined;
}

const MAX_PRICES = 60;

/** Keeps a search result's price and store for a product (the latest search wins). */
export function keepPrice(
  state: ConversationState,
  productId: string,
  price: { priceCents: number; locationId: string; vendorId: string },
): void {
  const entries = Object.entries(state.prices ?? {}).filter(([id]) => id !== productId);
  state.prices = Object.fromEntries([...entries.slice(-(MAX_PRICES - 1)), [productId, price]]);
}

/** At most this many history messages are kept; the oldest go first, never splitting a tool step. */
const MAX_HISTORY = 30;

/** The relay refuses a request over 64,000 bytes; the history keeps well under it. */
const MAX_HISTORY_BYTES = 36_000;

export function trimHistory(history: RelayMessage[]): RelayMessage[] {
  let out = history.slice(-MAX_HISTORY);
  while (
    out.length > 1 &&
    new TextEncoder().encode(JSON.stringify(out)).length > MAX_HISTORY_BYTES
  ) {
    out = out.slice(1);
  }
  // Start at a user message, so a tool result never loses the call it answers.
  const first = out.findIndex((message) => message.role === "user");
  out = first < 0 ? [] : out.slice(first);
  return out;
}

/** The relay's longest message (packages/contracts, `RelayMessage`). */
const RELAY_TEXT_MAX = 8_000;

/**
 * A text our code sent outside a turn (a `payment.failed` update), added to the model's history.
 * Joined to Dovo's own last reply when that ends the history, since two assistant messages in a
 * row are a shape not every chat template accepts; otherwise a message of its own.
 */
export function withOurText(history: RelayMessage[], text: string): RelayMessage[] {
  const last = history.at(-1);
  if (
    last?.role === "assistant" &&
    last.tool_calls === undefined &&
    typeof last.content === "string" &&
    last.content !== "" &&
    last.content.length + 2 + text.length <= RELAY_TEXT_MAX
  ) {
    return [...history.slice(0, -1), { role: "assistant", content: `${last.content}\n\n${text}` }];
  }
  return [...history, { role: "assistant", content: text }];
}

/** Conversations, agent logs and Durable Object history are kept 12 months (docs/ALGORITHMS.md §22). */
export const RETAIN_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Stores `history` (the current one plus what this turn added) with each message's time, trimmed
 * (`trimHistory`) and without anything over 12 months old.
 */
export function commitHistory(state: ConversationState, history: RelayMessage[], now: number) {
  const known = state.historyAt?.length === state.history.length ? state.historyAt : undefined;
  const at = history.map((_, i) => known?.[i] ?? now);
  let start = 0;
  while (start < at.length && (at[start] ?? now) < now - RETAIN_MS) start++;
  const kept = trimHistory(history.slice(start));
  state.history = kept;
  state.historyAt = at.slice(at.length - kept.length);
}
