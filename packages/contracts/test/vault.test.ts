import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AGENT_TOOLS,
  AUTH_AGENT_ENTRYPOINT,
  BookingDraft,
  EVENTS,
  LinkPurpose,
  OnboardingStep,
  OrderDraft,
  render,
  RPC,
  SECURE_LINK_PURPOSES_BY_CALLER,
  TEMPLATE_TODO,
  TEMPLATES,
  WALLET_ENTRYPOINTS,
  WALLET_MONEY_METHODS,
} from "../src";
import { id, sample } from "./fixtures";
import { schemaVocabulary } from "./support/describe-schema";

/**
 * The Vault's contract (D-156; D-089, D-091, D-102): saved cards kept by Stripe, opened and changed
 * on a secure page with the PIN, a `vault` link minted only by the wallet, and the card and points
 * carried with the PIN approval. Everything is additive; the wallet's old pieces are deprecated.
 */

const wallet = RPC["wallet-payments-service"];
const auth = RPC["auth-security-service"];
const keys = (schema: z.ZodType): string[] =>
  schema instanceof z.ZodObject ? Object.keys(schema.shape).sort() : [];
const UUID = id(41);
const PASS = "A".repeat(43);

describe("the vault link (D-156 item 2, D-091 item 2)", () => {
  it("is a link purpose that only the wallet may create", () => {
    expect(LinkPurpose.options).toContain("vault");
    for (const [caller, purposes] of Object.entries(SECURE_LINK_PURPOSES_BY_CALLER)) {
      const allowed = (purposes as readonly string[]).includes("vault");
      expect(allowed, caller).toBe(caller === "wallet-payments-service");
    }
    expect(AUTH_AGENT_ENTRYPOINT.linkPurposes as readonly string[]).not.toContain("vault");
  });

  it("is minted by createVaultLink, for agent-orchestrator alone, with the URL kept from the page and the logs", () => {
    const def = wallet.createVaultLink;
    // Still made during a SIM-change block or a long-inactive reset: the page refuses to open then
    // (BLOCKED, D-156 item 15), so the customer hears why instead of getting no link.
    expect(def.note).toMatch(/a SIM-change block or a long-inactive reset closes it/);
    expect(def.exposure).toBe("internal");
    expect(def.callers).toEqual(["agent-orchestrator"]);
    expect(def.kind).toBe("write");
    expect(def.idempotency).toBe("key");
    expect(keys(def.input)).toEqual(["idempotencyKey", "userId"]);
    expect(def.sensitiveOutput).toEqual(["url"]);
    expect(keys(def.output)).toEqual(["expiresAt", "url"]);
    // A model told to text Vault links again and again is capped (D-081 C13; security review L2).
    expect(def.errors).toContain("RATE_LIMITED");
    expect(WALLET_ENTRYPOINTS.AgentApi).toEqual({
      boundBy: ["agent-orchestrator"],
      methods: ["createVaultLink"],
    });
    expect(WALLET_ENTRYPOINTS.AgentReadApi.methods as readonly string[]).not.toContain(
      "createVaultLink",
    );
    expect(WALLET_MONEY_METHODS as readonly string[]).not.toContain("createVaultLink");
  });

  it("is opened by resolveLink like every other link", () => {
    const proof = auth.resolveLink.web?.proof;
    expect(proof?.kind === "link" ? proof.purposes : []).toContain("vault");
  });
});

describe("the Vault page (D-156 items 1 and 3)", () => {
  const pageMethods = ["getVault", "startCardSetup", "setDefaultCard", "removeCard"] as const;

  it.each(pageMethods)(
    "%s is reached only through a vault link, with the PIN's one-time pass",
    (name) => {
      const def = wallet[name];
      expect(def.callers).toEqual([]);
      expect(def.web?.proof).toEqual({ kind: "link", purposes: ["vault"] });
      expect(def.web?.supplied).toEqual(["userId"]);
      expect(def.web?.turnstile).toBe(true);
      expect(def.web?.rateLimit).toBe("strict");
      expect(keys(def.input)).toContain("vaultPass");
      expect(def.sensitive).toContain("vaultPass");
      expect(
        schemaVocabulary((def.input as z.ZodObject).shape["vaultPass"] as z.ZodType).named,
      ).toContain("OneTimeSecret");
      expect(def.errors).toContain("APPROVAL_INVALID");
      expect(WALLET_ENTRYPOINTS.SecurePagesApi.methods).toContain(name);
    },
  );

  it("getVault shows the cards and the points, and only brand, last 4, expiry and the default of a card", () => {
    const output = wallet.getVault.output as z.ZodObject;
    expect(keys(output)).toEqual(["cards", "points"]);
    const card = (output.shape["cards"] as z.ZodArray<z.ZodObject>).element;
    expect(keys(card)).toEqual(["brand", "cardId", "expMonth", "expYear", "isDefault", "last4"]);
    expect(keys(output.shape["points"] as z.ZodObject)).toEqual(["arriving", "balance"]);
    // It redeems the pass, so it is a write, made safe by the pass itself: used once (D-156 item 3),
    // a repeat is APPROVAL_INVALID and the page asks for the PIN again; nothing is stored.
    expect(wallet.getVault.kind).toBe("write");
    expect(wallet.getVault.idempotency).toBe("token");
    expect(keys(wallet.getVault.input)).toEqual(["userId", "vaultPass"]);
  });

  it("startCardSetup hands Stripe's SetupIntent client secret to that page only", () => {
    const def = wallet.startCardSetup;
    expect(def.kind).toBe("write");
    // Its pass is used once, as getVault's: a repeat is refused and the secret is never stored, so
    // a replayed request yields no secret (final review M2).
    expect(def.idempotency).toBe("token");
    expect(keys(def.input)).toEqual(["userId", "vaultPass"]);
    expect(def.sensitiveOutput).toEqual(["clientSecret"]);
    const secret = (def.output as z.ZodObject).shape["clientSecret"] as z.ZodType;
    expect(secret.safeParse("seti_1PqRsT_secret_abcDEF123").success).toBe(true);
    expect(secret.safeParse("pi_1PqRsT_secret_abcDEF123").success).toBe(false);
    expect(def.web?.pageOutput ?? keys(def.output)).toContain("clientSecret");
  });

  it("startCardSetup refuses an 11th card (D-156 item 7); the Vault's own list has no cap, so it always opens", () => {
    expect(wallet.startCardSetup.errors).toContain("LIMIT_EXCEEDED");
    expect(wallet.startCardSetup.note).toMatch(/at most 10 saved cards \(D-156 item 7\)/);
    // Saving happens in the webhook, which counts again; the secret goes to the page only.
    expect(wallet.startCardSetup.note).toMatch(/The webhook checks the cap again/);
    expect(wallet.startCardSetup.note).toMatch(/never logged or stored/);
    // A secret given out earlier saves no card once the Vault may no longer change (D-156 item 12).
    expect(wallet.startCardSetup.note).toMatch(
      /asks auth-security whether the Vault may still change \(D-156 item 12\)/,
    );
    // Right now (a freeze, a SIM-change block, the 24 hours after a reset, a lock), or a PIN reset
    // or change since the setup began; and closed when auth-security cannot answer (D-156 readings).
    expect(wallet.startCardSetup.note).toMatch(
      /the 24 hours after a reset, a lock\) or the PIN was reset or changed since the setup began/,
    );
    expect(wallet.startCardSetup.note).toMatch(/saves no card and detaches the payment method/);
    expect(wallet.startCardSetup.note).toMatch(/answers 500 so Stripe redelivers/);
    const cards = (wallet.getVault.output as z.ZodObject).shape["cards"] as z.ZodType;
    const card = (n: number) => ({ cardId: id(500 + n), brand: "visa", last4: "4242", expMonth: 1, expYear: 2030, isDefault: n === 0 });
    expect(cards.safeParse(Array.from({ length: 10 }, (_, n) => card(n))).success).toBe(true);
    // A Vault over the cap (a card saved before it) still opens, so a card can be removed (final review L8).
    expect(cards.safeParse(Array.from({ length: 11 }, (_, n) => card(n))).success).toBe(true);
    const choices = (wallet.listCards.output as z.ZodObject).shape["cards"] as z.ZodType;
    expect(choices.safeParse(Array.from({ length: 11 }, (_, n) => ({ cardId: id(600 + n), brand: "visa", last4: "4242", isDefault: n === 0 }))).success).toBe(true);
  }); // prettier-ignore

  it("removeCard refuses while a hold is open, and changes name the card", () => {
    expect(wallet.removeCard.errors).toContain("OPEN_HOLDS");
    // A change's answer is kept for a same-key repeat that redeems no pass, so it carries no card
    // data: only the plain acknowledgement (final review M1).
    expect(wallet.setDefaultCard.output).toBe(wallet.removeCard.output);
    expect(keys(wallet.removeCard.output)).toEqual(["ok"]);
    for (const name of ["setDefaultCard", "removeCard"] as const) {
      expect(keys(wallet[name].input)).toEqual(["cardId", "idempotencyKey", "userId", "vaultPass"]);
      expect(wallet[name].errors).toContain("NOT_FOUND");
      // A failed first call stores nothing, so its repeat redeems the pass anew (round-7 review L2).
      expect(wallet[name].note).toMatch(/stored answer once the change was made/);
      expect(wallet[name].note).toMatch(
        /redeems the pass anew, which is refused \(APPROVAL_INVALID\)/,
      );
    }
  });

  it("no Vault page method moves money", () => {
    for (const name of pageMethods)
      expect(WALLET_MONEY_METHODS as readonly string[], name).not.toContain(name);
  });
});

describe("the PIN on the Vault page (D-156 item 3)", () => {
  const verify = auth.verifyVaultPin;

  it("verifyVaultPin is reached only through a vault link and returns a one-time pass", () => {
    expect(verify.callers).toEqual([]);
    expect(verify.web?.proof).toEqual({ kind: "link", purposes: ["vault"] });
    expect(verify.web?.supplied).toEqual(["token"]);
    // Every try counts (D-156 item 9), as on the approve page: no key, so no retry is ever answered
    // without the PIN being checked and a wrong one counted.
    // Its own kind, not "token": the vault link is not single-use (final review M2).
    expect(verify.idempotency).toBe("counted");
    expect(keys(verify.input)).not.toContain("idempotencyKey");
    expect(verify.errors).not.toContain("IDEMPOTENCY_KEY_REUSED");
    expect(verify.note).toMatch(/D-156 item 9/);
    // Wrong tries on a vault link keep counting until it expires, even after a right PIN; they are
    // §7's own count, shared by every link, never a counter of the link's own (round-7 review M1).
    expect(verify.note).toMatch(
      /stay in §7's count, which every link shares, until that link expires/,
    );
    expect(verify.note).toMatch(/a right PIN clears the count but not them \(D-156 item 10\)/);
    // Per link: links live at the same time share the count, links one after another do not (final
    // check M1); a PIN reset clears them (D-156 item 13).
    expect(verify.note).toMatch(/at most 4 wrong tries per link that do not lock the PIN/);
    // A reset starts the count afresh, so a live link gives up to 4 more against the new PIN.
    expect(verify.note).toMatch(/up to 4 more against the new PIN/);
    expect(verify.note).toMatch(/links live at the same time share those 4/);
    expect(verify.note).not.toMatch(/however many links/);
    expect(verify.note).toMatch(/A PIN reset clears them \(D-156 item 13\)/);
    expect([...verify.sensitive].sort()).toEqual(["pin", "token"]);
    expect(verify.sensitiveOutput).toEqual(["vaultPass"]);
    expect(keys(verify.output)).toEqual(["expiresAt", "vaultPass"]);
  });

  it("refuses a change while the Vault is read-only, and every action while the PIN is locked", () => {
    for (const code of [
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "ACCOUNT_FROZEN",
      "BLOCKED",
      "PIN_RESET_HOLD",
      "LINK_INVALID",
      "LINK_EXPIRED",
    ] as const)
      expect(verify.errors, code).toContain(code);
    // A long-inactive reset is read-only too (D-156 item 14); it and a SIM-change block close the
    // Vault, opening included, since its cards answer support's identity check (item 15).
    expect(verify.note).toMatch(/closes it, opening included \(BLOCKED; D-156 items 14 and 15/);
    expect(verify.note).toMatch(
      /opens while the Vault is read-only during a freeze or the 24 hours after a PIN reset/,
    );
    expect(verify.note).not.toMatch(/CONFIRM/);
  });

  it("binds a pass to one action, and to the card for a removal or a new default", () => {
    const input = { token: sample.linkToken, pin: "2580" };
    expect(verify.input.safeParse({ ...input, action: "open" }).success).toBe(true);
    expect(verify.input.safeParse({ ...input, action: "add_card" }).success).toBe(true);
    expect(verify.input.safeParse({ ...input, action: "remove_card", cardId: UUID }).success).toBe(
      true,
    );
    expect(verify.input.safeParse({ ...input, action: "remove_card" }).success).toBe(false);
    expect(verify.input.safeParse({ ...input, action: "set_default" }).success).toBe(false);
    expect(verify.input.safeParse({ ...input, action: "open", cardId: UUID }).success).toBe(false);
    expect(verify.input.safeParse({ ...input, action: "pay" }).success).toBe(false);
  });

  it("redeemVaultPass is for the wallet alone, bound the same way, used once", () => {
    const redeem = auth.redeemVaultPass;
    expect(redeem.exposure).toBe("internal");
    expect(redeem.callers).toEqual(["wallet-payments-service"]);
    expect(redeem.sensitive).toContain("vaultPass");
    expect(redeem.errors).toEqual(["APPROVAL_INVALID"]);
    const bound = { userId: UUID, action: "set_default", cardId: UUID };
    const ok = { vaultPass: PASS, bound, idempotencyKey: sample.idempotencyKey };
    expect(redeem.input.safeParse(ok).success).toBe(true);
    expect(
      redeem.input.safeParse({ ...ok, bound: { userId: UUID, action: "set_default" } }).success,
    ).toBe(false);
    // A pass redeems once: the wallet keys a redemption by its own call, so a page's repeat is
    // refused; a lock since the PIN refuses every action (D-156 item 6), and so does a PIN reset or
    // change since it (D-156 item 11).
    expect(redeem.note).toMatch(/never by a value the page sends/);
    expect(redeem.note).toMatch(
      /once the PIN is locked or needs a reset since the PIN \(D-156 item 6\)/,
    );
    expect(redeem.note).toMatch(/or was reset or changed since the PIN \(D-156 item 11\)/);
    expect(redeem.note).toMatch(
      /or a SIM-change block or a long-inactive reset is active \(the Vault closed, D-156 item 15\)/,
    );
  });

  it("getVaultChangeState tells the wallet alone whether the Vault may still change (item 12)", () => {
    const read = auth.getVaultChangeState;
    expect(read.kind).toBe("read");
    expect(read.exposure).toBe("internal");
    expect(read.callers).toEqual(["wallet-payments-service"]);
    expect(read.errors).toEqual([]);
    const ok = { userId: UUID, since: "2026-12-06T15:00:00.000Z" };
    expect(read.input.safeParse(ok).success).toBe(true);
    expect(read.input.safeParse({ userId: UUID }).success).toBe(false);
    expect(read.input.safeParse({ ...ok, since: "yesterday" }).success).toBe(false);
    expect(read.input.safeParse({ ...ok, extra: true }).success).toBe(false);
    expect(read.output.safeParse({ mayChange: true }).success).toBe(true);
    expect(read.output.safeParse({ mayChange: "yes" }).success).toBe(false);
    // The read-only states right now, a lock, and a PIN reset or change since `since`; no PIN at all
    // answers false, so the webhook saves nothing (D-156 item 12 and readings).
    expect(read.note).toMatch(
      /a freeze, a SIM-change block, a reset after 90\+ days still waiting for support's identity check, the 24 hours after a PIN reset/,
    );
    expect(read.note).toMatch(/locked or needs a reset/);
    expect(read.note).toMatch(/reset or changed at or after `since`/);
    // A reset racing the pass's redemption can be stamped just before `since` (the final review's L1).
    expect(read.note).toMatch(/a reset stamped up to 5 minutes before `since` counts too/);
    expect(read.note).toMatch(/taken before the wallet redeems its `add_card` pass/);
    expect(read.note).toMatch(/no PIN/);
  });
});

describe("the card and the points on the PIN approval (D-156 item 1, D-102)", () => {
  const token = sample.linkToken;

  it("verifyPin takes the chosen card and up to 3 points, both optional", () => {
    const base = { token, pin: "2580" };
    expect(auth.verifyPin.input.safeParse(base).success).toBe(true);
    expect(
      auth.verifyPin.input.safeParse({ ...base, savedCardId: UUID, pointsUsed: 3 }).success,
    ).toBe(true);
    expect(auth.verifyPin.input.safeParse({ ...base, pointsUsed: 4 }).success).toBe(false);
    expect(auth.verifyPin.input.safeParse({ ...base, savedCardId: "pm_123" }).success).toBe(false);
  });

  it("pin.verified carries them, and redeemApproval binds the card and the points", () => {
    const data = EVENTS["pin.verified"].data as z.ZodObject;
    expect(keys(data)).toEqual(expect.arrayContaining(["pointsUsed", "savedCardId"]));
    const bound = (auth.redeemApproval.input as z.ZodObject).shape["bound"] as z.ZodObject;
    // Neither the card nor the points can change after the PIN (security review M1).
    expect(keys(bound)).toEqual(expect.arrayContaining(["pointsUsed", "savedCardId"]));
    const base = { userId: UUID, refType: "order", refId: UUID, amountCents: 3564 };
    const ok = { approvalId: sample.approvalId, idempotencyKey: sample.idempotencyKey };
    expect(auth.redeemApproval.input.safeParse({ ...ok, bound: base }).success).toBe(true);
    expect(
      auth.redeemApproval.input.safeParse({ ...ok, bound: { ...base, savedCardId: UUID } }).success,
    ).toBe(true);
    expect(
      auth.redeemApproval.input.safeParse({ ...ok, bound: { ...base, savedCardId: "pm_1" } })
        .success,
    ).toBe(false);
  });
});

describe("the saved card for order-booking and the summary (D-156 item 1, D-134)", () => {
  it("getDefaultCard is internal, for order-booking alone, and gives the card's id, brand and last 4, never the expiry", () => {
    const def = wallet.getDefaultCard;
    expect(def.exposure).toBe("internal");
    expect(def.callers).toEqual(["order-booking-service"]);
    expect(def.kind).toBe("read");
    expect(WALLET_ENTRYPOINTS.OrderBookingApi.methods).toContain("getDefaultCard");
    const ok = { card: { cardId: UUID, brand: "visa", last4: "4242" } };
    expect(def.output.safeParse(ok).success).toBe(true);
    expect(def.output.safeParse({ card: null }).success).toBe(true);
    // The summary needs brand and last 4 (DraftCard); the expiry month is support's identity check
    // and stays with the wallet (final review L3).
    const card = ((def.output as z.ZodObject).shape["card"] as z.ZodNullable<z.ZodObject>).unwrap();
    expect(keys(card)).toEqual(["brand", "cardId", "last4"]);
  });

  it("the approve page lists the cards through its own pin_approve link", () => {
    const def = wallet.listCards;
    expect(def.callers).toEqual([]);
    expect(def.kind).toBe("read");
    expect(def.web?.proof).toEqual({ kind: "link", purposes: ["pin_approve"] });
    expect(def.web?.supplied).toEqual(["userId"]);
    expect(WALLET_ENTRYPOINTS.SecurePagesApi.methods).toContain("listCards");
    // Brand and last 4 only: the expiry month is support's identity check (AUTH.md §2, D-091 item
    // 1), so it stays behind the PIN in getVault, never on a link alone (security review H1).
    const card = ((def.output as z.ZodObject).shape["cards"] as z.ZodArray<z.ZodObject>).element;
    expect(keys(card)).toEqual(["brand", "cardId", "isDefault", "last4"]);
  });

  it("a draft may name the saved card it will be paid with", () => {
    for (const schema of [OrderDraft, BookingDraft] as const) {
      const savedCard = (schema as z.ZodObject).shape["savedCard"] as z.ZodType;
      expect(savedCard.safeParse(undefined).success).toBe(true);
      expect(savedCard.safeParse({ brand: "visa", last4: "4242" }).success).toBe(true);
      expect(savedCard.safeParse({ brand: "visa", last4: "42" }).success).toBe(false);
    }
  });
});

describe("sign-up, the agent and the texts (D-156 item 1, D-091 item 3)", () => {
  it("VAULT_OFFERED joins the onboarding steps; WALLET_OFFERED stays until user-service moves", () => {
    expect(OnboardingStep.options).toContain("VAULT_OFFERED");
    expect(OnboardingStep.options).toContain("WALLET_OFFERED");
  });

  it("show_vault texts the Vault link through the wallet; the model never sees the link", () => {
    const tool = AGENT_TOOLS.show_vault;
    expect(tool.calls).toEqual(["wallet-payments-service.createVaultLink"]);
    expect(tool.guard).toBe("verified_user");
    expect(keys(tool.input)).toEqual([]);
  });

  it("vault.link and onboarding.vault_offer are written in English and French", () => {
    const url = "https://pay.heydovo.com/l/abc";
    const link = TEMPLATES["vault.link"];
    const en = render(link, "en", { url, expiresMinutes: 15 }).text;
    expect(en).toContain(url);
    expect(en).toContain("15 min");
    expect(render(link, "fr", { url, expiresMinutes: 15 }).text).toContain(url);
    const offer = TEMPLATES["onboarding.vault_offer"];
    expect(render(offer, "en", {}).text).not.toBe(render(offer, "fr", {}).text);
  });

  it("the wallet offer and top-up link are no longer templates to write", () => {
    const todo = TEMPLATE_TODO.map((entry) => entry.key);
    expect(todo).not.toContain("onboarding.wallet_offer");
    expect(todo).not.toContain("wallet.topup_link");
  });
});

describe("what goes, kept for callers in flight (D-156 item 1)", () => {
  it("getBalance, createTopUpLink and closeWallet are deprecated, the top-up link for the Vault link", () => {
    expect(wallet.createTopUpLink.deprecated).toEqual({
      since: "2026-12-06",
      use: "createVaultLink",
    });
    expect(wallet.getBalance.deprecated?.since).toBe("2026-12-06");
    expect(wallet.closeWallet.deprecated?.since).toBe("2026-12-06");
  });
});
