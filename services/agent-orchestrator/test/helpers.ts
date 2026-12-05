import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { handleFor, newState } from "../src/state";
import type { ConversationState } from "../src/state";

/** Fictional numbers (555-01xx) only; never a real person's. */
export const CUSTOMER = "+16135550142";
export const HASH = "a".repeat(64);
export const OTHER_HASH = "b".repeat(64);

export const silentLog = createLogger({
  service: "agent-orchestrator",
  correlationId: uuidv7(),
  sink: () => undefined,
});

/** A conversation where our code sent an order summary at `shownAt`, with sequence number 1. */
export function withSummary(shownAt: number, refType: "order" | "booking" = "order") {
  const state: ConversationState = newState();
  const draftId = uuidv7();
  const draft = handleFor(state, "draft", draftId);
  state.seq = 1;
  state.pending = {
    refType,
    draft,
    summaryHash: HASH,
    shownAt,
    seq: 1,
    summaryText:
      "Real Store: Garri x2 at $8.99 each. Delivery $6.50, about 45 min. Total $34.47. Want me to place the order?",
    totalCents: 3447,
  };
  return { state, draftId, draft };
}

export function received(
  overrides: Record<string, unknown> = {},
  data: Record<string, unknown> = {},
) {
  return {
    id: uuidv7(),
    type: "message.received",
    version: 1,
    occurredAt: new Date().toISOString(),
    correlationId: uuidv7(),
    idempotencyKey: `test-${uuidv7()}`,
    actor: { kind: "system" },
    data: {
      fromE164: CUSTOMER,
      channel: "sms",
      type: "text",
      textRedacted: "hello",
      redactions: [],
      mediaRefs: [],
      providerMessageId: `msg-${uuidv7()}`,
      ...data,
    },
    ...overrides,
  };
}
