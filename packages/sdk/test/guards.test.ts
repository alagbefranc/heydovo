import { describe, expect, it } from "vitest";

import {
  actsOnStoreOrder,
  APPROVAL_WORDS,
  cancelDecision,
  decideConsent,
  findActionCode,
  findPickupCode,
  hasMistypedCode,
  isObviousApproval,
  normalize,
  notMeAction,
  overCapChoice,
  parseShortForm,
  parseSummaryButton,
  whichDoYouMeanAnswer,
} from "../src";
import type { IncomingMessage, PendingSummary } from "../src";

const HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const OTHER_HASH = "a".repeat(64);
const T0 = Date.parse("2026-11-30T12:00:00Z");
const pending: PendingSummary = { summaryHash: HASH, shownAt: T0, seq: 10 };
const text = (
  t: string,
  seq = 11,
  from: IncomingMessage["from"] = "customer",
): IncomingMessage => ({
  from,
  seq,
  kind: "text",
  text: t,
});
const decide = (message: IncomingMessage, extra: { verdict?: unknown; now?: number } = {}) =>
  decideConsent({
    pending,
    message,
    latestCustomerSeq: message.seq,
    now: extra.now ?? T0 + 60_000,
    ...(extra.verdict === undefined ? {} : { verdict: extra.verdict }),
  });

describe("normalize", () => {
  it("ignores case, accents, curly apostrophes, punctuation and extra spaces", () => {
    expect(normalize("  D’ACCORD!!  ")).toBe("d'accord");
    expect(normalize("Prêt: D4821.")).toBe("pret d4821");
    expect(normalize("Ce n’était   pas moi")).toBe("ce n'etait pas moi");
  });
});

describe("the consent fast path (D-041)", () => {
  const allow = [
    "Yes",
    "yes!",
    "YES PLEASE",
    "ok",
    "Okay.",
    "go ahead",
    "Oui",
    "d’accord",
    "D'accord !",
    "c'est bon",
    "Vas-y",
    "👍",
    "👍👍",
    "✅",
  ];
  const deny = [
    "yes but make it 3",
    "yes?",
    "yes 2",
    "ok what about pickup",
    "sure, cheaper one though",
    "no",
    "not yet",
    "yesterday",
    "yes no",
    "YES D4821",
    "yes [REDACTED]",
    "",
    "maybe",
    "ok 👍 but later",
    "y?",
    "oui mais pas maintenant",
    "yes please send it to my other address",
  ];
  it.each(allow)("approves %j", (message) => {
    expect(isObviousApproval(message)).toBe(true);
  });
  it.each(deny)("does not approve %j", (message) => {
    expect(isObviousApproval(message)).toBe(false);
  });

  it("never approves an approval word with anything added", () => {
    for (const phrase of APPROVAL_WORDS) {
      for (const added of [" but", " mais", " 2", "?", " cheaper", " [REDACTED]", " later"]) {
        expect(isObviousApproval(phrase + added), phrase + added).toBe(false);
      }
    }
  });
});

describe("summary buttons", () => {
  it("reads confirm, change and cancel ids, and nothing else", () => {
    expect(parseSummaryButton(`confirm:${HASH}`)).toEqual({ kind: "confirm", summaryHash: HASH });
    expect(parseSummaryButton("change:D4821")).toEqual({ kind: "change", draftRef: "D4821" });
    expect(parseSummaryButton(`confirm:${HASH.toUpperCase()}`)).toBeUndefined();
    expect(parseSummaryButton(`confirm:${HASH}x`)).toBeUndefined();
    expect(parseSummaryButton("va:abc")).toBeUndefined();
  });
});

describe("the consent decision", () => {
  it("refuses without a summary, after 30 minutes, or for a message that is not the customer's latest after it", () => {
    expect(
      decideConsent({ pending: undefined, message: text("yes"), latestCustomerSeq: 11, now: T0 }),
    ).toEqual({
      result: "refused",
      reason: "no_summary",
    });
    expect(decide(text("yes"), { now: T0 + 30 * 60_000 })).toMatchObject({ reason: "expired" });
    expect(decide(text("yes", 11, "tool"))).toMatchObject({ reason: "not_customer" });
    expect(decide(text("yes", 11, "vendor"))).toMatchObject({ reason: "not_customer" });
    expect(decide(text("yes", 9))).toMatchObject({ reason: "not_after_summary" });
    expect(
      decideConsent({ pending, message: text("yes", 11), latestCustomerSeq: 12, now: T0 + 1 }),
    ).toMatchObject({ reason: "not_latest" });
  });

  it("approves by the current summary's button or an obvious word, and refuses an older summary's button", () => {
    expect(decide({ from: "customer", seq: 11, kind: "button", id: `confirm:${HASH}` })).toEqual({
      result: "approved",
      by: "button",
    });
    expect(
      decide({ from: "customer", seq: 11, kind: "button", id: `confirm:${OTHER_HASH}` }),
    ).toEqual({
      result: "refused",
      reason: "stale_button",
    });
    expect(decide(text("oui"))).toEqual({ result: "approved", by: "word" });
  });

  it("asks for the classifier only when the fast path does not settle it, and fails closed on its answer", () => {
    expect(decide(text("yeah go for it but cheaper"))).toEqual({ result: "classify" });
    const message = text("yeah that's fine, place it");
    expect(decide(message, { verdict: { verdict: "approve", confidence: 0.95 } })).toEqual({
      result: "approved",
      by: "classifier",
    });
    expect(decide(message, { verdict: { verdict: "approve", confidence: 0.5 } })).toEqual({
      result: "ask",
    });
    expect(decide(message, { verdict: { verdict: "unclear", confidence: 0.99 } })).toEqual({
      result: "ask",
    });
    expect(decide(message, { verdict: { verdict: "change", confidence: 0.9 } })).toEqual({
      result: "change",
    });
    expect(decide(message, { verdict: { verdict: "approve" } })).toEqual({ result: "ask" });
    expect(decide(message, { verdict: "approve" })).toEqual({ result: "ask" });
    expect(decide(message, { verdict: { verdict: "yes", confidence: 1 } })).toEqual({
      result: "ask",
    });
  });
});

describe("codes (D-048)", () => {
  it.each([
    ["ready 4f9", "4F9"],
    ["READY-4F9", "4F9"],
    ["Ready: 4 F 9.", "4F9"],
    ["4f9 ready", "4F9"],
    ["4F9 4f9", "4F9"],
  ])("finds the code in %j", (message, code) => {
    expect(findActionCode(message)).toEqual({ kind: "one", code });
  });

  it.each(["yes", "the", "oui", "ready by 5pm", "2kg of rice", "ready 4O9", "41F", "ok"])(
    "finds no code in %j",
    (message) => {
      expect(findActionCode(message)).toEqual({ kind: "none" });
    },
  );

  it("never picks between two different codes", () => {
    expect(findActionCode("4F9 or 7K3")).toEqual({ kind: "many" });
  });

  it("spots a mistyped code (to re-prompt), but not a time or a weight", () => {
    expect(hasMistypedCode("ready 4O9")).toBe(true);
    expect(hasMistypedCode("41F")).toBe(true);
    expect(hasMistypedCode("by 5PM")).toBe(false);
    expect(hasMistypedCode("yes")).toBe(false);
  });

  it("finds a pickup code, never a word", () => {
    expect(findPickupCode("picked k7p2qx")).toEqual({ kind: "one", code: "K7P2QX" });
    expect(findPickupCode("picked thanks")).toEqual({ kind: "none" });
    expect(findPickupCode("234567")).toEqual({ kind: "none" });
  });
});

describe("vendor short forms", () => {
  it.each([
    ["YES D4821", { action: "accept", ref: "D4821" }],
    ["d4821 yes", { action: "accept", ref: "D4821" }],
    ["oui", { action: "accept" }],
    ["ready 4f9", { action: "ready", code: "4F9" }],
    ["READY D4821 4F9", { action: "ready", ref: "D4821", code: "4F9" }],
    ["Prêt D4821", { action: "ready", ref: "D4821" }],
    ["prete", { action: "ready" }],
    ["PICKED K7P2QX", { action: "picked", pickupCode: "K7P2QX" }],
    ["remis k7p2qx d4821", { action: "picked", pickupCode: "K7P2QX", ref: "D4821" }],
    ["NO D4821 out of stock", { action: "decline", ref: "D4821", reason: "out of stock" }],
    ["NON D4821 rupture de stock", { action: "decline", ref: "D4821", reason: "rupture de stock" }],
    ["no", { action: "decline" }],
    ["Ready: 4 F 9.", { action: "ready", code: "4F9" }],
    ["picked k7p 2qx", { action: "picked", pickupCode: "K7P2QX" }],
    ["PAUSE", { action: "pause" }],
    ["pause 9c4", { action: "pause", code: "9C4" }],
    ["resume", { action: "resume" }],
    ["Reprendre", { action: "resume" }],
    ["help", { action: "help" }],
    ["aide", { action: "help" }],
  ])("reads %j", (message, expected) => {
    expect(parseShortForm(message)).toMatchObject({ ...expected, mistypedCode: false });
  });

  it.each([
    "got it, ready in 20",
    "yes please",
    "ready yes",
    "hello",
    "YES D4821 D4822",
    "ready 4F9 7K3",
    "out of palm oil",
    "close early today",
  ])("leaves %j to the vendor-mode agent", (message) => {
    expect(parseShortForm(message)).toBeUndefined();
  });

  it("marks a mistyped code so the agent re-prompts instead of verifying it", () => {
    expect(parseShortForm("ready 4O9")).toMatchObject({ action: "ready", mistypedCode: true });
    expect(parseShortForm("ready 4O9")?.code).toBeUndefined();
  });

  it("acts on a store order from a dual-role number only when it names the order (D-024)", () => {
    const bare = parseShortForm("yes");
    const named = parseShortForm("yes D4821");
    expect(bare && actsOnStoreOrder(bare, true)).toBe(false);
    expect(named && actsOnStoreOrder(named, true)).toBe(true);
    expect(bare && actsOnStoreOrder(bare, false)).toBe(true);
  });
});

describe('"That wasn\'t me" by SMS (D-035)', () => {
  it.each([
    "not me 4F9",
    "that wasn't me 4f9",
    "4F9 not me",
    "pas moi 4F9",
    "Ce n’était pas moi 4F9",
    "NOT ME! 4-F-9",
  ])("freezes with the code for %j", (message) => {
    expect(notMeAction(message)).toEqual({ kind: "freeze", code: "4F9" });
  });

  it.each(["4F9", "not me", "not me 4F9 7K3", "not me 4O9", "pas moi"])(
    "asks for %j",
    (message) => {
      expect(notMeAction(message)).toEqual({ kind: "ask" });
    },
  );

  it.each(["hello", "yes it was me", "thanks"])("ignores %j", (message) => {
    expect(notMeAction(message)).toEqual({ kind: "none" });
  });
});

describe("cancellation (no classifier: no PIN follows)", () => {
  const full = { refundCents: 3_564, paidCents: 3_564 };
  const partial = { refundCents: 3_014, paidCents: 3_564 };
  it("needs an obvious approval or the confirm button", () => {
    expect(cancelDecision({ text: "yes", channel: "sms", ...full })).toEqual({ kind: "approved" });
    expect(cancelDecision({ confirmButton: true, channel: "whatsapp", ...partial })).toEqual({
      kind: "approved",
    });
    expect(
      cancelDecision({ text: "yeah cancel it I guess", channel: "whatsapp", ...full }),
    ).toEqual({ kind: "ask" });
  });
  it("by SMS, a cancellation that costs money also needs the code", () => {
    expect(cancelDecision({ text: "yes", channel: "sms", ...partial })).toEqual({
      kind: "code_needed",
    });
    expect(cancelDecision({ text: "yes 4F9", channel: "sms", ...partial })).toEqual({
      kind: "approved",
      code: "4F9",
    });
    expect(cancelDecision({ confirmButton: true, channel: "sms", ...partial })).toEqual({
      kind: "code_needed",
    });
  });
});

describe("courier over the cap (matched in code)", () => {
  it("reads buttons and obvious words, and nothing else", () => {
    expect(overCapChoice({ buttonId: "overcap:pickup" })).toBe("pickup");
    expect(overCapChoice({ text: "Pay it" })).toBe("pay");
    expect(overCapChoice({ text: "I’ll pick it up" })).toBe("pickup");
    expect(overCapChoice({ text: "annuler" })).toBe("cancel");
    expect(overCapChoice({ text: "pay it but cheaper" })).toBe("unclear");
    expect(overCapChoice({ text: "hmm" })).toBe("unclear");
    expect(overCapChoice({ buttonId: "overcap:free" })).toBe("unclear");
  });
});

describe('"Is that for store order D4821?" (D-047)', () => {
  const base = {
    isNextMessage: true,
    questionSentAt: T0,
    now: T0 + 60_000,
    customerSummarySinceQuestion: false,
  };
  it("a yes or the button within 10 minutes, as the next message, means the store order", () => {
    expect(whichDoYouMeanAnswer({ ...base, text: "yes" })).toBe("store");
    expect(whichDoYouMeanAnswer({ ...base, text: "Oui" })).toBe("store");
    expect(whichDoYouMeanAnswer({ ...base, buttonIsStore: true })).toBe("store");
  });
  it("anything else stays a customer message", () => {
    expect(whichDoYouMeanAnswer({ ...base, text: "non" })).toBe("customer");
    expect(whichDoYouMeanAnswer({ ...base, text: "yes", now: T0 + 11 * 60_000 })).toBe("customer");
    expect(whichDoYouMeanAnswer({ ...base, text: "yes", customerSummarySinceQuestion: true })).toBe(
      "customer",
    );
    expect(whichDoYouMeanAnswer({ ...base, text: "yes", isNextMessage: false })).toBe("customer");
    expect(whichDoYouMeanAnswer({ ...base, text: "yes please do" })).toBe("customer");
  });
});

describe("security review cases (2026-11-30)", () => {
  it.each([
    "no problem",
    "no rush",
    "non merci",
    "no, accept D4821",
    "no need to decline D4821, I'll do it",
    "non rupture de stock",
    "ready?",
    "pause?",
    "ready D4821?",
    "ready ¿",
  ])("a natural message or a question is never a vendor command: %j", (message) => {
    expect(parseShortForm(message)).toBeUndefined();
  });

  it.each(["yes 👎", "yes ❌", "ok ؟", "ok ¿", "ok？", "yes 🚫"])(
    "a question or a 'no' sign never approves: %j",
    (message) => {
      expect(isObviousApproval(message)).toBe(false);
    },
  );

  it("a cancellation is never confirmed by order-approval words (no PIN follows)", () => {
    for (const words of ["place the order", "order it", "book it", "commande", "go ahead"]) {
      expect(
        cancelDecision({ text: words, channel: "whatsapp", refundCents: 3_014, paidCents: 3_564 }),
        words,
      ).toEqual({ kind: "ask" });
    }
  });

  it("a cancellation that costs money accepts the code typed alone or spaced, and refuses a question", () => {
    const partial = { channel: "sms" as const, refundCents: 3_014, paidCents: 3_564 };
    expect(cancelDecision({ text: "4F9", ...partial })).toEqual({ kind: "approved", code: "4F9" });
    expect(cancelDecision({ text: "yes 4 F 9", ...partial })).toEqual({
      kind: "approved",
      code: "4F9",
    });
    expect(cancelDecision({ text: "yes 4F9?", ...partial })).toEqual({ kind: "ask" });
    expect(cancelDecision({ text: "4F9 7K3", ...partial })).toEqual({ kind: "ask" });
  });

  it("invalid times and amounts fail closed", () => {
    expect(
      decideConsent({
        pending: { summaryHash: HASH, shownAt: Number.NaN, seq: 10 },
        message: text("yes"),
        latestCustomerSeq: 11,
        now: T0,
      }),
    ).toMatchObject({ result: "refused", reason: "expired" });
    expect(
      decideConsent({
        pending: { summaryHash: HASH, shownAt: undefined as unknown as number, seq: 10 },
        message: text("yes"),
        latestCustomerSeq: 11,
        now: T0,
      }),
    ).toMatchObject({ result: "refused", reason: "expired" });
    expect(
      cancelDecision({ text: "yes", channel: "sms", refundCents: Number.NaN, paidCents: 3_564 }),
    ).toEqual({
      kind: "ask",
    });
    expect(
      whichDoYouMeanAnswer({
        text: "yes",
        isNextMessage: true,
        questionSentAt: Number.NaN,
        now: T0,
        customerSummarySinceQuestion: false,
      }),
    ).toBe("customer");
  });

  it("spaced characters only make a code in a run of exactly three", () => {
    expect(findActionCode("D 4 8 2 1")).toEqual({ kind: "none" });
    expect(notMeAction("not me D 4 8 2 1")).toEqual({ kind: "ask" });
    expect(findActionCode("apt B 2 C 4")).toEqual({ kind: "none" });
    expect(findActionCode("4 F 9")).toEqual({ kind: "one", code: "4F9" });
  });

  it("questions and 'no' signs never choose or answer", () => {
    expect(overCapChoice({ text: "cancel?" })).toBe("unclear");
    expect(
      whichDoYouMeanAnswer({
        text: "yes?",
        isNextMessage: true,
        questionSentAt: T0,
        now: T0 + 1_000,
        customerSummarySinceQuestion: false,
      }),
    ).toBe("customer");
    expect(notMeAction("not me 4F9?")).toEqual({ kind: "ask" });
  });

  it("a dual-role number's short form with a live code names its order (D-024)", () => {
    const form = parseShortForm("ready 4F9");
    expect(form && actsOnStoreOrder(form, true)).toBe(true);
  });
});

describe("security re-review cases (2026-11-30)", () => {
  it.each([
    "pause ❓",
    "yes D4821 ❓",
    "yes D4821 ❔",
    "ready D4821 ❓",
    "ready ‽",
    "pause ;",
    "ready ՞",
    "ready ፧",
  ])("a question in any script is never a vendor command: %j", (message) => {
    expect(parseShortForm(message)).toBeUndefined();
  });

  it("a question in any script never freezes", () => {
    expect(notMeAction("not me 4F9 ❓")).toEqual({ kind: "ask" });
    expect(notMeAction("not me 4F9 ‽")).toEqual({ kind: "ask" });
  });

  it("missing or invalid sequence numbers never approve", () => {
    for (const seq of [Number.NaN, undefined, null, 10.5]) {
      expect(
        decideConsent({
          pending: { summaryHash: HASH, shownAt: T0, seq: seq as unknown as number },
          message: text("yes"),
          latestCustomerSeq: 11,
          now: T0 + 1,
        }),
      ).toMatchObject({ result: "refused", reason: "invalid" });
    }
    expect(
      decideConsent({
        pending,
        message: {
          from: "customer",
          seq: undefined as unknown as number,
          kind: "text",
          text: "yes",
        },
        latestCustomerSeq: undefined as unknown as number,
        now: T0 + 1,
      }),
    ).toMatchObject({ result: "refused", reason: "invalid" });
  });

  it("an unknown channel needs the code, and impossible amounts are never acted on", () => {
    for (const channel of ["SMS", "mms", "", undefined]) {
      expect(
        cancelDecision({
          text: "yes",
          channel: channel as unknown as string,
          refundCents: 0,
          paidCents: 1_000,
        }),
        String(channel),
      ).toEqual({ kind: "code_needed" });
    }
    expect(
      cancelDecision({ text: "yes", channel: "whatsapp", refundCents: 2_000, paidCents: 1_000 }),
    ).toEqual({ kind: "ask" });
    expect(
      cancelDecision({ text: "yes", channel: "whatsapp", refundCents: -1, paidCents: 1_000 }),
    ).toEqual({ kind: "ask" });
  });

  it("never reads a code or a ref out of a decline's reason", () => {
    expect(parseShortForm("no D4821 only 2 x 4 left")).toEqual({
      action: "decline",
      ref: "D4821",
      reason: "only 2 x 4 left",
      mistypedCode: false,
    });
    expect(parseShortForm("no d 4 8 D4821")?.code).toBeUndefined();
    expect(parseShortForm("no D4821 no stock")).toMatchObject({
      action: "decline",
      reason: "no stock",
    });
  });

  it("an emoji is an approval only for a summary, never a choice or a confirmation", () => {
    expect(overCapChoice({ text: "👍" })).toBe("unclear");
    expect(
      cancelDecision({ text: "👍", channel: "whatsapp", refundCents: 1_000, paidCents: 1_000 }),
    ).toEqual({ kind: "ask" });
    expect(isObviousApproval("👍")).toBe(true);
  });

  it("freezes only when the whole message is the wording and the code", () => {
    expect(notMeAction("not me 4F9 just kidding it was me")).toEqual({ kind: "ask" });
    expect(notMeAction("4F9 not me")).toEqual({ kind: "freeze", code: "4F9" });
  });

  it("reads a code typed in fullwidth characters", () => {
    expect(parseShortForm("ready ４Ｆ９")).toMatchObject({ action: "ready", code: "4F9" });
  });
});

describe("final security check cases (2026-11-30)", () => {
  it.each(["ready 5pm", "prêt 17h", "ready 2kg", "pause 2pm", "ready at 5pm"])(
    "a time or a weight after a command word is a natural message, not a short form: %j",
    (message) => {
      expect(parseShortForm(message)).toBeUndefined();
    },
  );

  it("joins pickup halves only when exactly one pair makes a pickup code", () => {
    expect(parseShortForm("picked 4F9 K7P 2QX")?.pickupCode).not.toBe("4F9K7P");
    expect(parseShortForm("picked k7p 2qx")).toMatchObject({ pickupCode: "K7P2QX" });
    expect(parseShortForm("picked 4F9 K7P2QX")).toMatchObject({
      pickupCode: "K7P2QX",
      code: "4F9",
    });
  });

  it("a word in any script breaks a spaced code", () => {
    expect(findActionCode("4 нет F 9")).toEqual({ kind: "none" });
    expect(
      cancelDecision({ text: "4 нет F 9", channel: "sms", refundCents: 3_014, paidCents: 3_564 }),
    ).toEqual({ kind: "ask" });
    expect(notMeAction("not me 4 нет F 9")).toEqual({ kind: "ask" });
  });
});
