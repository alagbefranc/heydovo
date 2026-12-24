import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { noReplies } from "../src/limits";
import { asksForDovo } from "../src/prechecks";
import { servicesFrom } from "../src/services";
import { newState } from "../src/state";
import { HANDOFF_TIMEOUT_MS, runTurn } from "../src/turn";
import { CUSTOMER, silentLog } from "./helpers";

/**
 * The customer ends a handoff themselves (D-150): a whole message that plainly asks for Dovo,
 * matched in code like HELP / AIDE; anything else during a handoff stays silent.
 */

describe("asksForDovo", () => {
  it("matches the plain asks, in English and French, whatever the case, accents and punctuation", () => {
    for (const t of [
      "Dovo",
      "dovo?",
      "  DOVO!! ",
      "talk to Dovo",
      "Talk to dovo please",
      "back to Dovo.",
      "'back to Dovo'",
      "‘back to Dovo’",
      '"back to Dovo"',
      "talk to Dovo again",
      "can I talk to Dovo",
    ]) {
      expect(asksForDovo(t), t).toBeDefined();
    }
    for (const t of [
      "parler à Dovo",
      "Retour à Dovo",
      "retour a dovo svp",
      "Je veux parler à Dovo",
      "« retour à Dovo »",
      "retourner à Dovo",
    ]) {
      expect(asksForDovo(t), t).toBe("fr");
    }
    expect(asksForDovo("talk to Dovo")).toBe("en");
  });

  it("leaves near-misses alone: only the whole message counts", () => {
    for (const t of [
      "Dovo is useless",
      "don't talk to dovo",
      "do not go back to Dovo",
      "I don't want Dovo",
      "talk to dovo later",
      "dovo dovo",
      "where is my order dovo",
      "ne pas parler à Dovo",
      // A greeting to the person waited for is not an ask to end the handoff.
      "Hey Dovo",
      "Hi Dovo",
      "Bonjour Dovo",
      // A "no" sign refuses.
      "Dovo 👎",
      "back to Dovo ❌",
      "",
      "[REDACTED]",
    ]) {
      expect(asksForDovo(t), t).toBeUndefined();
    }
  });
});

const NOW = Date.parse("2026-12-05T15:00:00Z");
const USER = "019a0000-0000-7000-8000-0000000000e1";

function inHandoff(since = NOW - 60_000) {
  const state = newState();
  state.handoff = true;
  state.handoffSince = since;
  state.handoffUserId = USER;
  return state;
}

const turn = (state: ReturnType<typeof newState>, text: string, type: "text" | "media" = "text") =>
  runTurn(
    state,
    { providerMessageId: `msg-${uuidv7()}`, type, textRedacted: text, redactions: [] },
    {
      relay: () => {
        throw new Error("the model must not be called during a handoff");
      },
      services: servicesFrom(env),
      phoneE164: CUSTOMER,
      ourNumber: CUSTOMER,
      now: () => NOW,
      log: silentLog,
      correlationId: uuidv7(),
      keyBase: "ao-unit",
      bookings: true,
      replies: noReplies(),
    },
  );

describe("a handoff the customer ends (D-150)", () => {
  it("'talk to Dovo' ends it: handoff.ended (user_ended), the fixed reply, no model", async () => {
    const state = inHandoff();
    const out = await turn(state, "Talk to Dovo!");
    expect(out).toMatchObject({ path: "handoff_ended", modelCalls: 0 });
    expect(out.outgoing.map((m) => m.source)).toEqual(["handoff.ended"]);
    expect(out.log?.handoffEnded).toEqual({ userId: USER, reason: "user_ended" });
    expect(state.handoff).toBe(false);
    expect(state.handoffSince).toBeUndefined();
    expect(state.handoffUserId).toBeUndefined();
  });

  it("answers in French for 'retour à Dovo'", async () => {
    const state = inHandoff();
    const out = await turn(state, "retour à Dovo");
    expect(out.outgoing.map((m) => [m.source, state.locale])).toEqual([["handoff.ended", "fr"]]);
  });

  it("a bare 'Dovo' keeps the conversation's language", async () => {
    const state = inHandoff();
    state.locale = "fr";
    const out = await turn(state, "Dovo");
    expect(out.outgoing.map((m) => [m.source, state.locale])).toEqual([["handoff.ended", "fr"]]);
  });

  it("with no user id known it still ends and answers, with no event", async () => {
    const state = inHandoff();
    delete state.handoffUserId;
    const out = await turn(state, "back to Dovo");
    expect(out.path).toBe("handoff_ended");
    expect(out.log?.handoffEnded).toBeUndefined();
    expect(state.handoff).toBe(false);
  });

  it("a photo captioned 'Dovo' is not a text asking for Dovo", async () => {
    const state = inHandoff();
    expect((await turn(state, "Dovo", "media")).path).toBe("handoff_active");
  });

  it("anything else stays silent and the handoff stays", async () => {
    const state = inHandoff();
    for (const t of ["Dovo is useless", "don't talk to dovo", "hello?"]) {
      const out = await turn(state, t);
      expect(out, t).toMatchObject({ path: "handoff_active", outgoing: [], modelCalls: 0 });
    }
    expect(state.handoff).toBe(true);
  });

  it("an emergency still comes first", async () => {
    const state = inHandoff();
    expect((await turn(state, "I smell gas")).path).toBe("emergency");
    expect(state.handoff).toBe(true);
  });

  it("the timeout still ends it as timed_out", async () => {
    const state = inHandoff(NOW - HANDOFF_TIMEOUT_MS - 1);
    // A photo: past the handoff it gets the fixed reply, so no model is reached here either.
    const out = await turn(state, "", "media");
    expect(out.path).toBe("unsupported");
    expect(out.log?.handoffEnded).toEqual({ userId: USER, reason: "timed_out" });
  });
});
