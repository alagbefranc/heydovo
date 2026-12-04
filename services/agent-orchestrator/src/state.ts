import type { Locale } from "@heydovo/contracts";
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
  summaryHash: string;
  /** When our code sent the summary (ms). */
  shownAt: number;
  /** The conversation sequence number of the summary. */
  seq: number;
  /** The summary as sent, plain text: all the consent classifier may see. */
  summaryText: string;
  totalCents: number;
}

export interface ConversationState {
  /** Increases by one for every message in or out. */
  seq: number;
  locale: Locale;
  /** Recent model-visible history (no system message): masked, scrubbed, untrusted parts wrapped. */
  history: RelayMessage[];
  pending?: PendingSummary;
  /** handle → id, and the reverse, so the model never sees an id. */
  handles: Record<string, string>;
  /** A person has taken over: no model, no reply from Dovo. */
  handoff: boolean;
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
