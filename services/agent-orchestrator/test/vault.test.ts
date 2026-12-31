import { render, TEMPLATES } from "@heydovo/contracts";
import { RpcError } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { classifierMessages } from "../src/consent";
import { sendKeyFor } from "../src/messages";
import type { ConversationDO } from "../src/conversation";
import { uuidv7 } from "../src/lib/ids";
import { noReplies } from "../src/limits";
import { PROMPT_VERSION, systemPrompt } from "../src/prompt";
import { MODEL, servicesFrom } from "../src/services";
import { newState } from "../src/state";
import type { ConversationState } from "../src/state";
import {
  bookingSummaryVars,
  PHASE1_TOOLS,
  productSummaryVars,
  relayTools,
  runTool,
} from "../src/tools";
import type { ToolContext } from "../src/tools";
import type { UserProfile } from "../src/types";
import { runTurn } from "../src/turn";
import { maskCard, parseVerified, vaultLinkRefusal } from "../src/vault";
import { HASH, received, silentLog, withSummary } from "./helpers";

/**
 * Step 7c: agent-orchestrator's part of the Vault (D-156 item 2, D-158 items 1 and 2). The Vault
 * link is texted by our code from the wallet's `AgentApi` (`createVaultLink`); the model gets a
 * status, never the link. `VAULT_ENABLED` (on for staging only) gates the link and the offer.
 */

const NOW = Date.parse("2026-12-07T15:00:00Z");
const USER = "0193a4b2-0000-7000-8000-0000000000a1";
const VAULT_URL = "https://heydovo.com/l/vault-token";

const profile: UserProfile = {
  userId: USER,
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  frozen: false,
};

interface VaultCall {
  userId: string;
  idempotencyKey: string;
}

/** The wallet's `createVaultLink` as a fake: each call recorded, answered in turn. */
function fakeVault(...answers: (Error | { url: string; expiresAt: string })[]) {
  const calls: VaultCall[] = [];
  return {
    calls,
    client: {
      createVaultLink: (input: VaultCall) => {
        calls.push(input);
        const next = answers.shift() ?? new Error("no more answers");
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
    },
  };
}

const refused = (code: string) =>
  new RpcError("wallet-payments-service.createVaultLink", code, 409);

function context(vault: unknown, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    state: newState(),
    services: { ...servicesFrom({}), vault } as never,
    now: NOW,
    correlationId: "0193a4b2-0000-7000-8000-000000000000",
    keyBase: "ao-test-key",
    bookings: true,
    message: { from: "customer", seq: 1, kind: "text", text: "show me my vault", at: NOW } as never,
    classify: () => Promise.reject(new Error("never classified")),
    profile: () => Promise.resolve(profile),
    outgoing: [],
    routes: [],
    log: silentLog,
    ...overrides,
  };
}

describe("show_vault: our code texts the Vault link (D-156 item 2)", () => {
  it("is one of the model's tools, with no argument naming a user, link or key", () => {
    expect(PHASE1_TOOLS).toContain("show_vault");
    const tool = relayTools().find((t) => t.function.name === "show_vault");
    expect(tool?.function.parameters?.["properties"]).toEqual({});
  });

  it("texts vault.link with its minutes left; the model gets a status, never the link", async () => {
    const vault = fakeVault({
      url: VAULT_URL,
      expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    });
    const ctx = context(vault.client);
    const out = await runTool("show_vault", "{}", ctx);
    expect(out).toEqual({ result: { ok: true, status: "link_sent" }, endTurn: true });
    expect(JSON.stringify(out)).not.toContain("heydovo.com");
    // The user comes from the verified sender, the key from the inbound message.
    expect(vault.calls).toEqual([{ userId: USER, idempotencyKey: "ao-test-key:vault" }]);
    expect(ctx.outgoing).toHaveLength(1);
    expect(ctx.outgoing[0]).toMatchObject({
      source: "vault.link",
      text: render(TEMPLATES["vault.link"], "en", { url: VAULT_URL, expiresMinutes: 15 }).text,
      linkButton: { url: VAULT_URL },
    });
  });

  it("its text is sent under a key naming the link (a redelivered turn re-keys it: the new text must not be dropped as a repeat)", async () => {
    const at = new Date(NOW + 15 * 60_000).toISOString();
    const first = context(fakeVault({ url: VAULT_URL, expiresAt: at }).client);
    await runTool("show_vault", "{}", first);
    const key = first.outgoing[0]?.sendKey ?? "none";
    expect(key).toMatch(/^ao-test-key:vault:[0-9a-f]{16}$/);
    // Within the contract's IdempotencyKey as sent, in its longest real forms too.
    const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
    expect(key).toMatch(IDEMPOTENCY_KEY);
    const base = `ao-${"f".repeat(40)}`;
    expect(`${base}:vault:${uuidv7()}`).toMatch(IDEMPOTENCY_KEY);
    expect(`${base}:vault:${"f".repeat(16)}`).toMatch(IDEMPOTENCY_KEY);
    const again = context(fakeVault({ url: `${VAULT_URL}-rekeyed`, expiresAt: at }).client);
    await runTool("show_vault", "{}", again);
    expect(again.outgoing[0]?.sendKey).not.toBe(key);
  });

  it("once per turn: a second call in the same turn texts nothing more and asks the wallet nothing", async () => {
    const vault = fakeVault({
      url: VAULT_URL,
      expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    });
    const ctx = context(vault.client);
    await runTool("show_vault", "{}", ctx);
    expect((await runTool("show_vault", "{}", ctx)).result).toEqual({
      ok: true,
      status: "link_sent",
    });
    expect(vault.calls).toHaveLength(1);
    expect(ctx.outgoing).toHaveLength(1);
  });

  it("texting the link withdraws a summary or cancel offer still waiting: a later 'ok' answers the Vault text, never them (and the default card may change there)", async () => {
    const at = new Date(NOW + 15 * 60_000).toISOString();
    const { state } = withSummary(NOW - 60_000);
    state.pendingCancel = {
      ref: "P4801",
      refId: uuidv7(),
      refundCents: 1549,
      paidCents: 1549,
      shownAt: NOW - 30_000,
      seq: 0,
    };
    await runTool(
      "show_vault",
      "{}",
      context(fakeVault({ url: VAULT_URL, expiresAt: at }).client, { state }),
    );
    expect(state.pending).toBeUndefined();
    expect(state.pendingCancel).toBeUndefined();
    // Nothing texted (a refusal): the summary stays.
    const kept = withSummary(NOW - 60_000).state;
    await runTool(
      "show_vault",
      "{}",
      context(fakeVault(refused("PIN_LOCKED")).client, { state: kept }),
    );
    expect(kept.pending).toBeDefined();
  });

  it('off (VAULT_ENABLED not "true") or the wallet not bound: nothing is asked or texted', async () => {
    const ctx = context(undefined);
    expect((await runTool("show_vault", "{}", ctx)).result).toEqual({
      ok: false,
      error: "vault_unavailable",
    });
    expect(ctx.outgoing).toEqual([]);
  });

  it("only for a verified, active account", async () => {
    const vault = fakeVault();
    const ctx = context(vault.client, {
      profile: () => Promise.resolve({ ...profile, verifiedAt: undefined } as never),
    });
    expect((await runTool("show_vault", "{}", ctx)).result).toEqual({
      ok: false,
      error: "not_verified",
    });
    expect(vault.calls).toEqual([]);
  });

  it("the wallet's refusals become statuses the model can explain; nothing is texted", async () => {
    for (const [code, status] of [
      ["PIN_LOCKED", "pin_locked"],
      ["PIN_RESET_REQUIRED", "pin_reset_required"],
      ["RATE_LIMITED", "too_many_links"],
      ["NOT_FOUND", "no_pin"],
    ] as const) {
      const ctx = context(fakeVault(refused(code)).client);
      expect((await runTool("show_vault", "{}", ctx)).result, code).toEqual({
        ok: false,
        error: status,
      });
      expect(ctx.outgoing).toEqual([]);
    }
    // Anything else is the tool's failure, as for every tool: unavailable, nothing texted.
    const other = context(fakeVault(refused("UNAVAILABLE")).client);
    expect((await runTool("show_vault", "{}", other)).result).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(other.outgoing).toEqual([]);
  });

  it("IDEMPOTENCY_KEY_REUSED (the link under this key expired or was voided): asked once more under a new key", async () => {
    const vault = fakeVault(refused("IDEMPOTENCY_KEY_REUSED"), {
      url: VAULT_URL,
      expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    });
    const ctx = context(vault.client);
    expect((await runTool("show_vault", "{}", ctx)).result).toEqual({
      ok: true,
      status: "link_sent",
    });
    expect(vault.calls).toHaveLength(2);
    expect(vault.calls[1]?.idempotencyKey).toMatch(/^ao-test-key:vault:[0-9a-f-]{36}$/);
    // Refused again: unavailable, nothing texted, no third try.
    const twice = fakeVault(refused("IDEMPOTENCY_KEY_REUSED"), refused("IDEMPOTENCY_KEY_REUSED"));
    const again = context(twice.client);
    expect((await runTool("show_vault", "{}", again)).result).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(twice.calls).toHaveLength(2);
    expect(again.outgoing).toEqual([]);
  });

  it("a link with under a minute left (a turn re-run near its end re-keys it) is not texted: one fresh link under a new key instead", async () => {
    const soon = new Date(NOW + 30_000).toISOString();
    const vault = fakeVault(
      { url: VAULT_URL, expiresAt: soon },
      { url: `${VAULT_URL}-fresh`, expiresAt: new Date(NOW + 15 * 60_000).toISOString() },
    );
    const ctx = context(vault.client);
    expect((await runTool("show_vault", "{}", ctx)).result).toEqual({
      ok: true,
      status: "link_sent",
    });
    expect(vault.calls[1]?.idempotencyKey).toMatch(/^ao-test-key:vault:[0-9a-f-]{36}$/);
    expect(ctx.outgoing[0]?.linkButton?.url).toBe(`${VAULT_URL}-fresh`);
    // Both nearly expired: nothing texted.
    const both = context(
      fakeVault({ url: VAULT_URL, expiresAt: soon }, { url: VAULT_URL, expiresAt: soon }).client,
    );
    expect((await runTool("show_vault", "{}", both)).result).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(both.outgoing).toEqual([]);
  });

  it("vaultLinkRefusal maps only the wallet's documented refusals", () => {
    expect(vaultLinkRefusal("PIN_LOCKED")).toBe("pin_locked");
    expect(vaultLinkRefusal("IDEMPOTENCY_KEY_REUSED")).toBeUndefined();
    expect(vaultLinkRefusal("UNAVAILABLE")).toBeUndefined();
    expect(vaultLinkRefusal("toString")).toBeUndefined();
  });
});

describe("VAULT_ENABLED and the wallet's AgentApi (D-158 item 2)", () => {
  const binding = { createVaultLink: () => Promise.resolve({}) };
  it('the Vault client exists only when the flag is exactly "true" and the wallet is bound', () => {
    expect(servicesFrom({ WALLET: binding, VAULT_ENABLED: "true" }).vault).toBeDefined();
    expect(servicesFrom({ WALLET: binding, VAULT_ENABLED: "false" }).vault).toBeUndefined();
    expect(servicesFrom({ WALLET: binding }).vault).toBeUndefined();
    expect(servicesFrom({ WALLET: binding, VAULT_ENABLED: "TRUE" }).vault).toBeUndefined();
    expect(servicesFrom({ VAULT_ENABLED: "true" }).vault).toBeUndefined();
  });
});

describe("the summary names the saved card that pays (D-134, D-156)", () => {
  const order = {
    draftId: "019a0000-0000-7000-8000-0000000000d1",
    ref: "P4822",
    status: "SUMMARY_SHOWN",
    vendorId: "019a0000-0000-7000-8000-000000000001",
    vendorName: "Real Store",
    fulfilment: "pickup",
    lines: [
      {
        productId: "019a0000-0000-7000-8000-0000000000a1",
        name: "Garri",
        qty: 2,
        unitPriceCents: 1299,
        taxCents: 0,
      },
    ],
    totals: {
      itemsSubtotalCents: 2598,
      itemsTaxCents: 0,
      feesTaxCents: 0,
      taxCents: 0,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      totalCents: 2848,
    },
    paymentPlan: { walletCents: 2848, linkCents: 0 },
    savedCard: { brand: "Visa", last4: "4242" },
    summaryHash: HASH,
    summaryExpiresAt: new Date(NOW + 1_800_000).toISOString(),
    etaAt: new Date(NOW + 20 * 60_000).toISOString(),
  };
  const pickup = { line1: "1 Main St", city: "Winnipeg" };
  const text = (vars: unknown, locale: "en" | "fr" = "en") =>
    render(TEMPLATES["summary.product"], locale, vars as never).text;

  it("a PIN plan on the saved card: 'Pay with Visa •••• 4242, approved with your PIN.'", () => {
    const vars = productSummaryVars(order as never, pickup, "en", NOW);
    expect(vars?.["payment"]).toEqual({ kind: "card", brand: "Visa", last4: "4242" });
    expect(text(vars)).toContain("Total $28.48. Pay with Visa •••• 4242, approved with your PIN.");
    expect(text(productSummaryVars(order as never, pickup, "fr", NOW), "fr")).toContain(
      "Paiement avec Visa •••• 4242, approuvé avec votre NIP.",
    );
  });

  it("no summary for a PIN plan without its card, or a plan split between a card and a link", () => {
    const { savedCard: _card, ...noCard } = order;
    expect(productSummaryVars(noCard as never, pickup, "en", NOW)).toBeUndefined();
    const split = { ...order, paymentPlan: { walletCents: 1000, linkCents: 1848 } };
    expect(productSummaryVars(split as never, pickup, "en", NOW)).toBeUndefined();
  });

  it("a plan with nothing on a card pays by link, as before (a zero total included)", () => {
    const zero = { ...order, paymentPlan: { walletCents: 0, linkCents: 0 } };
    expect(productSummaryVars(zero as never, pickup, "en", NOW)?.["payment"]).toEqual({
      kind: "link",
    });
  });

  it("a link plan pays by link, whatever card the draft names", () => {
    const link = { ...order, paymentPlan: { walletCents: 0, linkCents: 2848 } };
    expect(productSummaryVars(link as never, pickup, "en", NOW)?.["payment"]).toEqual({
      kind: "link",
    });
  });

  it("a booking on the saved card names it too; without it, no summary", () => {
    const booking = {
      vendorName: "Fix-It",
      serviceName: "Leak repair",
      slotStart: "2026-12-06T20:00:00.000Z",
      slotEnd: "2026-12-06T22:00:00.000Z",
      calloutFeeCents: 9900,
      totals: { serviceFeeCents: 250, taxCents: 1320, totalCents: 11470 },
      paymentPlan: { walletCents: 11470, linkCents: 0 },
      savedCard: { brand: "Mastercard", last4: "4444" },
    };
    const vars = bookingSummaryVars(booking as never, "America/Toronto", "en");
    expect(render(TEMPLATES["summary.booking"], "en", vars as never).text).toContain(
      "Pay with Mastercard •••• 4444, approved with your PIN.",
    );
    const { savedCard: _card, ...noCard } = booking;
    expect(bookingSummaryVars(noCard as never, "America/Toronto", "en")).toBeUndefined();
  });
});

describe("the consent classifier never sees a card's last four digits", () => {
  it("maskCard hides the digits after the dots, in English and French", () => {
    expect(maskCard("Total $28.48. Pay with Visa •••• 4242, approved with your PIN.")).toBe(
      "Total $28.48. Pay with Visa •••• ****, approved with your PIN.",
    );
    expect(maskCard("Paiement avec Visa •••• 4242, approuvé")).toBe(
      "Paiement avec Visa •••• ****, approuvé",
    );
    // Prices, quantities and a link plan are left as they are.
    expect(maskCard("Garri x2 at $12.99 each. Total $28.48. Pay by secure link.")).toBe(
      "Garri x2 at $12.99 each. Total $28.48. Pay by secure link.",
    );
  });

  it("on the real summaries, in English and French, the classifier never gets the digits", () => {
    const order = {
      draftId: "019a0000-0000-7000-8000-0000000000d1",
      ref: "P4822",
      vendorName: "Real Store",
      fulfilment: "pickup",
      lines: [{ productId: "x", name: "Garri", qty: 1, unitPriceCents: 1299, taxCents: 0 }],
      totals: { taxCents: 0, deliveryFeeCents: 0, serviceFeeCents: 250, totalCents: 1549 },
      paymentPlan: { walletCents: 1549, linkCents: 0 },
      savedCard: { brand: "Visa", last4: "4242" },
      etaAt: new Date(NOW + 20 * 60_000).toISOString(),
    };
    const booking = {
      vendorName: "Fix-It",
      serviceName: "Leak repair",
      slotStart: "2026-12-06T20:00:00.000Z",
      slotEnd: "2026-12-06T22:00:00.000Z",
      calloutFeeCents: 9900,
      totals: { serviceFeeCents: 250, taxCents: 1320, totalCents: 11470 },
      paymentPlan: { walletCents: 11470, linkCents: 0 },
      savedCard: { brand: "Visa", last4: "4242" },
    };
    const pickup = { line1: "1 Main St", city: "Winnipeg" };
    for (const locale of ["en", "fr"] as const) {
      const summaries = [
        render(
          TEMPLATES["summary.product"],
          locale,
          productSummaryVars(order as never, pickup, locale, NOW) as never,
        ).text,
        render(
          TEMPLATES["summary.booking"],
          locale,
          bookingSummaryVars(booking as never, "America/Toronto", locale) as never,
        ).text,
      ];
      for (const summary of summaries) {
        expect(summary, locale).toContain("4242");
        expect(JSON.stringify(classifierMessages(summary, "oui")), locale).not.toContain("4242");
      }
    }
  });

  it("the classifier's input carries the summary with the card masked", () => {
    const messages = classifierMessages(
      "Total $28.48. Pay with Visa •••• 4242, approved with your PIN.",
      "yes go ahead",
    );
    expect(JSON.stringify(messages)).not.toContain("4242");
    expect(JSON.stringify(messages)).toContain("Visa •••• ****");
  });
});

describe("the prompt tells the model what show_vault's answers mean (rule 18)", () => {
  it("names the Vault, its answers, and that the link is texted by our system", () => {
    // Rule 18 came with 2026-12-07.2; rule 19 (a summary withdrawn at the yes) with 2026-12-08.1.
    expect(PROMPT_VERSION).toBe("2026-12-08.3");
    const prompt = systemPrompt("en");
    expect(prompt).toMatch(/18\.[^\n]*Vault[^\n]*show_vault/);
    expect(prompt).toMatch(/show_vault[^\n]*our system texts[^\n]*never write a link/i);
    // Five links an hour, each living 15 minutes: the earlier ones may all have expired.
    expect(prompt).toMatch(
      /too_many_links, that a link was sent recently, so they can ask again in an hour/,
    );
    // D-158 item 2: off, the agent never offers the Vault; on, only our system's text does.
    expect(prompt).toMatch(/18\.[^\n]*Never bring up the Vault or saving a card yourself/);
    for (const status of [
      "vault_unavailable",
      "pin_locked",
      "pin_reset_required",
      "too_many_links",
      "no_pin",
    ]) {
      expect(prompt).toContain(status);
    }
  });
});

describe("user.verified: the Vault offer's event (D-158 item 1)", () => {
  const body = {
    id: "0193a4b2-0000-7000-8000-0000000000e9",
    type: "user.verified",
    version: 1,
    occurredAt: "2026-12-07T14:59:00.000Z",
    correlationId: "0193a4b2-0000-7000-8000-0000000000c9",
    idempotencyKey: "test-user-verified-1",
    actor: { kind: "system" },
    data: { userId: USER, verifiedAt: "2026-12-07T14:59:00.000Z" },
  };

  it("parseVerified checks the event against its contract and keeps its time", () => {
    expect(parseVerified(body)).toEqual({
      id: body.id,
      correlationId: body.correlationId,
      occurredAt: body.occurredAt,
      userId: USER,
    });
    expect(parseVerified({ ...body, data: { userId: "x" } })).toHaveProperty("invalid");
    expect(parseVerified({ ...body, type: "user.registered" })).toBeUndefined();
  });
});

describe("the Vault offer in the conversation (D-158 item 1; ConversationDO.offerVault)", () => {
  const OFFER = render(TEMPLATES["onboarding.vault_offer"], "en", {}).text;

  /**
   * A conversation on `phone` whose user-service is a stand-in that moves the step (the real one
   * refuses VAULT_OFFERED until step 8: test/integration), and whose sends are read here.
   */
  async function conversation(
    phone: string,
    state: ConversationState,
    over: {
      vault?: string;
      holder?: string;
      step?: string;
      status?: string;
      failSends?: number;
    } = {},
  ) {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    const sent: string[] = [];
    const steps: unknown[] = [];
    let step = over.step ?? "VERIFIED";
    let failSends = over.failSends ?? 0;
    await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
      await ctx.storage.put("phone", phone);
      await ctx.storage.put("state", state);
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        VAULT_ENABLED: over.vault ?? "true",
        USER_SERVICE: {
          getByPhone: () =>
            Promise.resolve({
              ...profile,
              userId: over.holder ?? USER,
              status: over.status ?? "active",
              onboardingStep: step,
            }),
          setOnboardingStep: (input: { step: string }) => {
            steps.push(input);
            step = input.step;
            return Promise.resolve({ step: input.step, updatedAt: new Date().toISOString() });
          },
        },
        TO_MESSAGING_GATEWAY: {
          send: (m: { data: { text: string } }) => {
            if (failSends > 0) {
              failSends -= 1;
              return Promise.reject(new Error("queue down"));
            }
            sent.push(m.data.text);
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    const stored = () =>
      runInDurableObject(stub, (_i: ConversationDO, ctx) =>
        ctx.storage.get<ConversationState>("state"),
      );
    return { stub, sent, steps, stored };
  }

  const verifiedEvent = () => ({
    id: uuidv7(),
    correlationId: uuidv7(),
    occurredAt: new Date().toISOString(),
    userId: USER,
  });

  const signedUp = () => {
    const state = newState();
    state.history = [{ role: "user", content: "done, I set my PIN" }];
    state.historyAt = [Date.now()];
    return state;
  };

  it("moves the person to VAULT_OFFERED, then texts the offer once, in the model's history", async () => {
    const c = await conversation("+16135550271", signedUp());
    const event = verifiedEvent();
    expect(await c.stub.offerVault({ event })).toBe("sent");
    expect(c.steps).toEqual([
      { userId: USER, step: "VAULT_OFFERED", idempotencyKey: `ao-ev-${event.id}:vault_offered` },
    ]);
    expect(c.sent).toEqual([OFFER]);
    expect((await c.stored())?.history.at(-1)).toEqual({ role: "assistant", content: OFFER });
    // A redelivery: nothing more.
    expect(await c.stub.offerVault({ event })).toBe("duplicate");
    expect(c.sent).toHaveLength(1);
  });

  it("after it, a bare answer to an open 'no courier' offer is unsure: it may be about the Vault (D-250)", async () => {
    const state = signedUp();
    const now = Date.now();
    state.offers = [
      {
        refId: "0193a4b2-0000-7000-8000-0000000000d1",
        ref: "D4821",
        userId: USER,
        vendorName: "Real Store",
        pickupRefundCents: 735,
        cancelRefundCents: 3447,
        replyBy: now + 3_600_000,
        sentAt: now,
        readFrom: now,
        seq: 1,
      },
    ];
    const c = await conversation("+16135550299", state);
    expect(await c.stub.offerVault({ event: verifiedEvent() })).toBe("sent");
    expect((await c.stored())?.offers?.[0]?.unsure).toBe(true);
  });

  it("never while a summary or a cancel offer waits for a yes (the offer would make that yes ambiguous)", async () => {
    const waiting = withSummary(Date.now()).state;
    const c = await conversation("+16135550272", waiting);
    expect(await c.stub.offerVault({ event: verifiedEvent() })).toBe("busy");
    const cancelling = signedUp();
    cancelling.pendingCancel = {
      ref: "P4801",
      refId: uuidv7(),
      refundCents: 1549,
      paidCents: 1549,
      shownAt: Date.now(),
      seq: 0,
    };
    const d = await conversation("+16135550273", cancelling);
    expect(await d.stub.offerVault({ event: verifiedEvent() })).toBe("busy");
    expect([...c.sent, ...d.sent, ...c.steps, ...d.steps]).toEqual([]);
  });

  it("a send that fails after the step moved: the event's retry still texts the offer once; another event then offers nothing", async () => {
    const c = await conversation("+16135550280", signedUp(), { failSends: 1 });
    const event = verifiedEvent();
    await expect(
      runInDurableObject(c.stub, (instance: ConversationDO) => instance.offerVault({ event })),
    ).rejects.toThrow("queue down");
    expect(c.sent).toEqual([]);
    // The queue's retry of the same event: the step is already VAULT_OFFERED (moved by this event).
    expect(await c.stub.offerVault({ event })).toBe("sent");
    expect(c.sent).toEqual([OFFER]);
    // The same key both times, so user-service answers the retry as the first call.
    expect(c.steps.map((s) => (s as { idempotencyKey: string }).idempotencyKey)).toEqual([
      `ao-ev-${event.id}:vault_offered`,
      `ao-ev-${event.id}:vault_offered`,
    ]);
    // A second, different event (a replay with a new id): the person is past VERIFIED.
    expect(await c.stub.offerVault({ event: verifiedEvent() })).toBe("not_offered");
    expect(c.sent).toHaveLength(1);
  });

  it("only to an active account", async () => {
    const suspended = await conversation("+16135550281", signedUp(), { status: "suspended" });
    expect(await suspended.stub.offerVault({ event: verifiedEvent() })).toBe("not_offered");
    expect([...suspended.sent, ...suspended.steps]).toEqual([]);
  });

  it("only to a person just verified (step VERIFIED), and never during a staff handoff", async () => {
    const active = await conversation("+16135550276", signedUp(), { step: "ACTIVE" });
    expect(await active.stub.offerVault({ event: verifiedEvent() })).toBe("not_offered");
    const staffed = signedUp();
    staffed.handoff = true;
    const human = await conversation("+16135550277", staffed);
    expect(await human.stub.offerVault({ event: verifiedEvent() })).toBe("busy");
    expect([...active.sent, ...human.sent, ...active.steps, ...human.steps]).toEqual([]);
  });

  it("never with VAULT_ENABLED off, or once the number is someone else's", async () => {
    const off = await conversation("+16135550274", signedUp(), { vault: "false" });
    expect(await off.stub.offerVault({ event: verifiedEvent() })).toBe("not_offered");
    const moved = await conversation("+16135550275", signedUp(), { holder: uuidv7() });
    expect(await moved.stub.offerVault({ event: verifiedEvent() })).toBe("not_owner");
    expect([...off.sent, ...moved.sent, ...off.steps, ...moved.steps]).toEqual([]);
  });
});

describe("a turn whose model asks for the Vault (prompt rule 18)", () => {
  it("texts one link however many calls the model makes, and keeps the URL out of the state and history", async () => {
    const vault = fakeVault({
      url: VAULT_URL,
      expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    });
    const user = {
      getByPhone: () => Promise.resolve(profile),
      listAddresses: () => Promise.resolve({ items: [] }),
    };
    const call = (id: string) => ({
      id,
      type: "function" as const,
      function: { name: "show_vault", arguments: "{}" },
    });
    let asked = 0;
    const state = newState();
    const out = await runTurn(
      state,
      {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "show me my vault",
        redactions: [],
      },
      {
        relay: () => {
          asked += 1;
          return Promise.resolve({
            kind: "ok",
            content: null,
            toolCalls: [call("c1"), call("c2")],
            model: "test",
            usage: { promptTokens: 1, completionTokens: 1 },
          });
        },
        services: { ...servicesFrom({}), user, vault: vault.client } as never,
        phoneE164: "+16135550278",
        ourNumber: "+14375633122",
        now: () => NOW,
        log: silentLog,
        correlationId: uuidv7(),
        keyBase: "ao-unit",
        bookings: true,
        replies: noReplies(),
      },
    );
    expect(asked).toBe(1);
    expect(vault.calls).toHaveLength(1);
    expect(out.outgoing.map((m) => m.source)).toEqual(["vault.link"]);
    expect(out.outgoing[0]?.sendKey).toMatch(/^ao-unit:vault:[0-9a-f]{16}$/);
    expect(JSON.stringify(state)).not.toContain("heydovo.com/l/");
  });
});

describe("the conversation sends the Vault text under its own key (ConversationDO, a whole turn)", () => {
  it("the model's show_vault call ends in one message.send keyed by the link, and no URL in storage", async () => {
    const phone = "+16135550279";
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    const keys: string[] = [];
    await runInDurableObject(stub, (instance: ConversationDO) => {
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        VAULT_ENABLED: "true",
        USER_SERVICE: {
          getByPhone: () => Promise.resolve(profile),
          listAddresses: () => Promise.resolve({ items: [] }),
        },
        WALLET: {
          createVaultLink: () =>
            Promise.resolve({
              url: VAULT_URL,
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            }),
        },
        MESSAGING_GATEWAY: {
          relayModel: () =>
            Promise.resolve({
              status: "ok",
              model: MODEL,
              message: {
                content: null,
                tool_calls: [
                  { id: "c1", type: "function", function: { name: "show_vault", arguments: "{}" } },
                ],
              },
              usage: { promptTokens: 1, completionTokens: 1 },
            }),
        },
        TO_MESSAGING_GATEWAY: {
          send: (m: { idempotencyKey: string }) => {
            keys.push(m.idempotencyKey);
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    const event = received({}, { fromE164: phone, textRedacted: "show me my vault" });
    const out = await stub.receive({
      phoneE164: phone,
      correlationId: event.correlationId,
      inbound: {
        providerMessageId: event.data.providerMessageId,
        type: "text",
        textRedacted: "show me my vault",
        redactions: [],
      },
    });
    expect(out.outgoing.map((m) => m.source)).toEqual(["vault.link"]);
    expect(keys).toEqual([expect.stringMatching(/^ao-[0-9a-f]{40}:vault:[0-9a-f]{16}$/)]);
    const stored = await runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
      JSON.stringify([...(await ctx.storage.list()).entries()]),
    );
    expect(stored).not.toContain("heydovo.com/l/");
  });
});

describe("a waiting summary withdrawn by the Vault link is stored before the text goes", () => {
  it("the send fails: the turn is retried, and the stored state already has no summary to approve", async () => {
    const phone = "+16135550282";
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    const { state } = withSummary(Date.now() - 60_000);
    await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
      await ctx.storage.put("phone", phone);
      await ctx.storage.put("state", state);
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        VAULT_ENABLED: "true",
        USER_SERVICE: {
          getByPhone: () => Promise.resolve(profile),
          listAddresses: () => Promise.resolve({ items: [] }),
        },
        WALLET: {
          createVaultLink: () =>
            Promise.resolve({
              url: VAULT_URL,
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            }),
        },
        MESSAGING_GATEWAY: {
          relayModel: () =>
            Promise.resolve({
              status: "ok",
              model: MODEL,
              message: {
                content: null,
                tool_calls: [
                  { id: "c1", type: "function", function: { name: "show_vault", arguments: "{}" } },
                ],
              },
              usage: { promptTokens: 1, completionTokens: 1 },
            }),
        },
        TO_MESSAGING_GATEWAY: { send: () => Promise.reject(new Error("queue down")) },
      } as unknown as Env;
    });
    const event = received({}, { fromE164: phone, textRedacted: "show me my vault first" });
    await expect(
      runInDurableObject(stub, (instance: ConversationDO) =>
        instance.receive({
          phoneE164: phone,
          correlationId: event.correlationId,
          inbound: {
            providerMessageId: event.data.providerMessageId,
            type: "text",
            textRedacted: "show me my vault first",
            redactions: [],
          },
        }),
      ),
    ).rejects.toThrow("queue down");
    const stored = await runInDurableObject(stub, (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    expect(stored?.pending).toBeUndefined();
    expect(stored?.pendingCancel).toBeUndefined();
  });
});

describe("message.send keys", () => {
  it("a message's own key wins; otherwise <turn key>:out<index>", () => {
    expect(sendKeyFor({ text: "a", source: "model" }, "ao-x", 2)).toBe("ao-x:out2");
    expect(
      sendKeyFor({ text: "a", source: "vault.link", sendKey: "ao-x:vault:ab" }, "ao-x", 0),
    ).toBe("ao-x:vault:ab");
  });
});
