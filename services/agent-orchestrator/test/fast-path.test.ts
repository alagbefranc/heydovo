import { RelayMessage } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { noReplies } from "../src/limits";
import { conversationLines, systemPrompt } from "../src/prompt";
import type { Relay } from "../src/services";
import { servicesFrom } from "../src/services";
import type { ConversationState } from "../src/state";
import { runTurn } from "../src/turn";
import { CUSTOMER, silentLog, withSummary } from "./helpers";

/**
 * Staging 2026-12-05: a summary approved by "Yes" on the fast path (no model) was paid and
 * delivered, and the customer's "Thanks" got the model asking them to approve it again. The fast
 * path kept only "Yes" in the history, so the model never learned what our code did with it.
 * Nothing is faked: no other service runs here, so the confirm's call to order-booking fails.
 */

const turn = (state: ConversationState, text: string, now: number, relay?: Relay) =>
  runTurn(
    state,
    { providerMessageId: `msg-${uuidv7()}`, type: "text", textRedacted: text, redactions: [] },
    {
      relay:
        relay ??
        (() => {
          throw new Error("the fast path never calls the model");
        }),
      services: servicesFrom(env),
      phoneE164: CUSTOMER,
      ourNumber: CUSTOMER,
      now: () => now,
      log: silentLog,
      correlationId: uuidv7(),
      keyBase: "ao-unit",
      bookings: true,
      replies: noReplies(),
    },
  );

describe("the consent fast path writes what our code did into the history", () => {
  it("a chat yes is followed by its confirm call and result, as the model path keeps them", async () => {
    const now = Date.now();
    const { state, draft } = withSummary(now - 60_000);
    const out = await turn(state, "Yes", now);
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0 });
    const [yes, call, result] = state.history;
    expect(yes).toEqual({ role: "user", content: "Yes" });
    expect(call).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          type: "function",
          function: { name: "confirm_order", arguments: `{"draftId":"${draft}"}` },
        },
      ],
    });
    expect(result).toMatchObject({ role: "tool" });
    if (call?.role !== "assistant" || result?.role !== "tool") throw new Error("no step");
    expect(result.tool_call_id).toBe(call.tool_calls?.[0]?.id);
    // order-booking is not running here: its call fails, recorded as that, never "link_sent".
    expect(result.content).toContain('{"ok":false,"error":"failed"}');
    expect(result.content).not.toContain("link_sent");
    // Valid relay messages: the next model call sends them as they are.
    for (const m of state.history) expect(RelayMessage.safeParse(m).success).toBe(true);
    // Nothing was confirmed: the summary still waits.
    expect(state.pending?.draft).toBe(draft);
  });

  it("a booking's approval is recorded as confirm_booking", async () => {
    const now = Date.now();
    const { state } = withSummary(now - 60_000, "booking");
    await turn(state, "oui", now);
    const call = state.history[1];
    expect(call?.role === "assistant" && call.tool_calls?.[0]?.function.name).toBe(
      "confirm_booking",
    );
  });
});

describe("the model is told by our code whether a summary waits and which order is latest", () => {
  it("no summary waiting, the latest order's ref, and track before any word about it", () => {
    const lines = conversationLines({
      waiting: undefined,
      latest: { refType: "order", ref: "D4675" },
    });
    expect(lines).toMatch(/^Summary: none is waiting for approval\./m);
    expect(lines).toMatch(/^Latest: order D4675 [^\n]*call track/m);
    expect(conversationLines({ waiting: "booking", latest: undefined })).toMatch(
      /^Summary: a booking summary was sent and waits for the person's approval\./m,
    );
    // A ref is code-written, but only its letters and digits ever reach the prompt.
    expect(
      conversationLines({ waiting: undefined, latest: { refType: "order", ref: "D46\n75 x" } }),
    ).toContain("order D4675x ");
  });

  it("the system prompt carries the lines and the rule to read them", () => {
    const prompt = systemPrompt("en", undefined, undefined, {
      waiting: undefined,
      latest: { refType: "order", ref: "D4675" },
    });
    expect(prompt).toContain("Latest: order D4675");
    expect(prompt).toMatch(/Never ask the person to approve a summary unless the 'Summary:' line/);
  });

  it("a model turn after a confirmed order sees no waiting summary and the order's ref", async () => {
    const now = Date.now();
    const { state } = withSummary(now - 60_000);
    // As the confirm left it (src/tools.ts confirm): no pending, the order in refs.
    delete state.pending;
    state.refs = [{ refId: uuidv7(), refType: "order", ref: "D4675" }];
    let system = "";
    await turn(state, "Thanks", now, (input) => {
      system = input.messages[0]?.content ?? "";
      return Promise.resolve({ kind: "failed" });
    });
    expect(system).toContain("Summary: none is waiting for approval.");
    expect(system).toContain("Latest: order D4675");
  });

  it("a summary whose first name was asked for (D-129) is not waiting for approval yet", async () => {
    const now = Date.now();
    const { state } = withSummary(now - 60_000);
    if (state.pending !== undefined) state.pending.needsName = true;
    let system = "";
    await turn(state, "Sam", now, (input) => {
      system = input.messages[0]?.content ?? "";
      return Promise.resolve({ kind: "failed" });
    });
    expect(system).toContain("Summary: none is waiting for approval.");
  });

  it("the rule says how to go on when no summary waits", () => {
    expect(systemPrompt("en")).toMatch(/still want it, make a new draft/);
  });

  it("a summary past its 30 minutes is not waiting", async () => {
    const now = Date.now();
    const { state } = withSummary(now - 31 * 60_000);
    let system = "";
    await turn(state, "hello", now, (input) => {
      system = input.messages[0]?.content ?? "";
      return Promise.resolve({ kind: "failed" });
    });
    expect(system).toContain("Summary: none is waiting for approval.");
  });
});
