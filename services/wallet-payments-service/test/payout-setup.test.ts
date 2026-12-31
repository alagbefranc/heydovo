import { walletPaymentsMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import { describe, expect, it, vi } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { payoutSetup } from "../src/payout-setup";
import type { RecipientAccount } from "../src/stripe";
import { stripeOverFetch } from "../src/stripe-fetch";
import { FAKE_STRIPE_SECRET_KEY } from "./fake-keys";
import { harness, meta, VENDOR } from "./helpers";
import type { Harness } from "./helpers";

/**
 * Where a store's payout set-up stands (D-256): Stripe's own words turned into one of the contract's states,
 * and who may ask. `ready` is said only when every part of it was read and says so.
 */

const DEADLINE = Date.parse("2027-01-31T00:00:00.000Z");
/** An account that can be paid, with nothing asked for. */
const paid = (over: Partial<RecipientAccount> = {}): RecipientAccount => ({
  closed: false,
  transfers: is("active"),
  payouts: is("active"),
  requirements: [],
  soonest: undefined,
  ...over,
});
/** A capability with that status, and Stripe's codes for it. */
const is = (status: string, ...codes: string[]) => ({ status, codes });
const item = (deadline: string, awaiting = "user") => ({ awaiting, deadline });

describe("Stripe's words, in one state", () => {
  it.each<[string, Partial<RecipientAccount>, string]>([
    ["transfers and bank payouts active, nothing due", {}, "ready"],
    ["Stripe reports no bank payouts capability", { payouts: undefined }, "ready"],
    ["only something for later", { requirements: [item("eventually_due")] }, "ready"],

    ["closed", { closed: true }, "blocked"],
    ["transfers unsupported", { transfers: is("unsupported", "unsupported_business") }, "blocked"],
    ["bank payouts unsupported", { payouts: is("unsupported", "unsupported_country") }, "blocked"],
    [
      "unsupported, whatever is due: filling it in would change nothing",
      { transfers: is("unsupported"), requirements: [item("past_due")] },
      "blocked",
    ],
    // A rejected account, as Stripe says it at the pinned version, and restricted for a reason it
    // does not give: the same words.
    [
      "transfers restricted, no reason given",
      { transfers: is("restricted", "restricted_other"), payouts: is("restricted") },
      "blocked",
    ],
    [
      "bank payouts restricted, no reason given",
      { payouts: is("restricted", "restricted_other") },
      "blocked",
    ],
    // The same from Stripe's version 2026-09-30 on.
    [
      "transfers rejected",
      { transfers: is("rejected", "rejected_fraud"), requirements: [item("past_due")] },
      "blocked",
    ],
    ["bank payouts rejected", { payouts: is("rejected", "rejected_other") }, "blocked"],
    ["rejected, with no code for why", { transfers: is("rejected") }, "blocked"],
    ["a rejection's code alone", { transfers: is("restricted", "rejected_listed") }, "blocked"],
    [
      "bank payouts, a rejection's code alone",
      { payouts: is("restricted", "rejected_platform_other") },
      "blocked",
    ],

    [
      "a new account: details past due",
      {
        transfers: is("restricted", "requirements_past_due"),
        payouts: is("restricted", "requirements_past_due"),
        requirements: [item("past_due")],
      },
      "action_needed",
    ],
    [
      "no reason given, but something is asked of the owner",
      { transfers: is("restricted", "restricted_other"), requirements: [item("past_due")] },
      "action_needed",
    ],
    ["still paid, details due", { requirements: [item("currently_due")] }, "action_needed"],
    [
      "one for the owner among others",
      {
        requirements: [item("eventually_due"), item("past_due", "stripe"), item("currently_due")],
      },
      "action_needed",
    ],

    ["transfers pending", { transfers: is("pending", "determining_status") }, "in_review"],
    ["transfers restricted, nothing asked", { transfers: is("restricted") }, "in_review"],
    ["bank payouts pending", { payouts: is("pending") }, "in_review"],
    ["bank payouts restricted", { payouts: is("restricted") }, "in_review"],
    ["Stripe itself must act", { requirements: [item("currently_due", "stripe")] }, "in_review"],
    [
      "no reason given, while Stripe itself must act",
      {
        transfers: is("restricted", "restricted_other"),
        requirements: [item("past_due", "stripe")],
      },
      "in_review",
    ],
    [
      "no reason given, and the requirements not said: something may be asked of the owner",
      { transfers: is("restricted", "restricted_other"), requirements: undefined },
      "in_review",
    ],
    [
      "no reason given beside a check that is running",
      {
        transfers: is("restricted", "requirements_pending_verification", "restricted_other"),
      },
      "in_review",
    ],
    [
      "an empty list, while the summary says something is due",
      { soonest: { status: "past_due", at: undefined } },
      "in_review",
    ],

    ["no transfers capability", { transfers: undefined }, "in_review"],
    ["requirements not said", { requirements: undefined }, "in_review"],
    [
      "nothing said at all",
      { transfers: undefined, payouts: undefined, requirements: undefined },
      "in_review",
    ],
    ["a transfers status we do not know", { transfers: is("sleeping") }, "in_review"],
    ["a payouts status we do not know", { payouts: is("sleeping") }, "in_review"],
    ["a deadline status we do not know", { requirements: [item("overdue")] }, "in_review"],
    [
      "due from someone we do not know",
      { requirements: [item("past_due", "platform")] },
      "in_review",
    ],
  ])("%s", (_name, over, state) => {
    expect(payoutSetup(paid(over))).toEqual({ state });
  });

  describe("dueBy", () => {
    const due = [item("currently_due")];
    it.each<[string, Partial<RecipientAccount>, Record<string, string>]>([
      [
        "the deadline of what is due",
        { requirements: due, soonest: { status: "currently_due", at: DEADLINE } },
        { state: "action_needed", dueBy: "2027-01-31T00:00:00.000Z" },
      ],
      [
        "none when Stripe gives no time",
        { requirements: due, soonest: { status: "currently_due", at: undefined } },
        { state: "action_needed" },
      ],
      [
        "none when something is past due already: a later date would say there is time left",
        {
          requirements: [item("past_due"), item("eventually_due")],
          soonest: { status: "past_due", at: DEADLINE },
        },
        { state: "action_needed" },
      ],
      [
        "none when nothing is asked of the owner",
        {
          requirements: [item("currently_due", "stripe")],
          soonest: { status: "currently_due", at: DEADLINE },
        },
        { state: "in_review" },
      ],
      [
        "none for what is only for later",
        {
          requirements: [item("eventually_due")],
          soonest: { status: "eventually_due", at: DEADLINE },
        },
        { state: "ready" },
      ],
    ])("%s", (_name, over, out) => {
      expect(payoutSetup(paid(over))).toEqual(out);
    });
  });
});

describe("getPayoutSetup (D-256): the store's owner alone, read from Stripe, kept nowhere", () => {
  const ACCOUNT = "acct_fakeVENDOR01";
  const actor = (over: Record<string, unknown> = {}) => ({
    kind: "vendor" as const,
    id: uuidv7(),
    vendorId: VENDOR,
    role: "owner" as const,
    locationIds: [],
    vendorStatus: "approved" as const,
    via: "portal" as const,
    ...over,
  });
  const ask = (t: Harness, over: Record<string, unknown> = {}) =>
    t.h.getPayoutSetup({ actor: actor(over) }, meta());
  const reads = (t: Harness) => t.stripe.calls.filter((c) => c === "getRecipientAccount").length;
  /** A store whose account Stripe answers for. */
  const withAccount = (options: Parameters<typeof harness>[0] = {}) => {
    const t = harness(options);
    t.db.seed.connect(VENDOR, ACCOUNT);
    t.stripe.recipients.set(ACCOUNT, paid());
    return t;
  };

  it("no payout account: not_started, and Stripe is not asked", async () => {
    const t = harness();
    expect(await ask(t)).toEqual({ state: "not_started" });
    expect(t.stripe.calls).toEqual([]);
  });

  it("the store's own account, asked of Stripe once, and nothing written", async () => {
    const t = withAccount();
    const tx = vi.spyOn(t.deps.store, "tx");
    expect(await ask(t)).toEqual({ state: "ready" });
    expect(t.stripe.recipientReads).toEqual([{ accountId: ACCOUNT, timeoutMs: 2_000 }]);
    expect(t.stripe.calls).toEqual(["getRecipientAccount"]);
    // One read of the row, never a write.
    expect(tx.mock.calls.map(([, , access]) => access)).toEqual(["read"]);
    expect(t.db.state.keyed.size).toBe(0);
    expect(t.db.state.events).toEqual([]);
  });

  it("asked again, Stripe is asked again: no state is kept", async () => {
    const t = withAccount();
    await ask(t);
    t.stripe.recipients.set(
      ACCOUNT,
      paid({
        requirements: [item("currently_due")],
        soonest: { status: "currently_due", at: DEADLINE },
      }),
    );
    expect(await ask(t)).toEqual({
      state: "action_needed",
      dueBy: "2027-01-31T00:00:00.000Z",
    });
  });

  it.each(["applied", "under_review", "approved", "paused"])(
    "the owner of a store %s may ask",
    async (vendorStatus) => {
      expect(await ask(withAccount(), { vendorStatus })).toEqual({ state: "ready" });
    },
  );

  it.each([
    { role: "manager" },
    { role: "staff" },
    // As for the link (D-248): there is nothing for them to set up.
    { vendorStatus: "rejected" },
    { vendorStatus: "closed" },
  ])("%j is refused before anything is read", async (over) => {
    const t = withAccount();
    const tx = vi.spyOn(t.deps.store, "tx");
    await expect(ask(t, over)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx).not.toHaveBeenCalled();
    expect(t.stripe.calls).toEqual([]);
  });

  it("another store's owner reads their own store, never this one; an account named in the input is refused", async () => {
    const t = withAccount();
    expect(await ask(t, { vendorId: uuidv7() })).toEqual({ state: "not_started" });
    for (const extra of [{ vendorId: VENDOR }, { accountId: ACCOUNT }]) {
      await expect(
        t.h.getPayoutSetup({ actor: actor({ vendorId: uuidv7() }), ...extra }, meta()),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(t.stripe.calls).toEqual([]);
  });

  it("a customer or a staff member of ours is no store's owner: refused", async () => {
    const t = withAccount();
    for (const other of [
      { kind: "user", id: uuidv7(), via: "sms" },
      { kind: "staff", id: uuidv7(), role: "owner", via: "admin_portal" },
    ]) {
      await expect(t.h.getPayoutSetup({ actor: other }, meta())).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    expect(t.stripe.calls).toEqual([]);
  });

  it("the set-up switched off (PAYOUT_SETUP_ENABLED): the state is still told", async () => {
    expect(await ask(withAccount({ payoutSetup: false }))).toEqual({ state: "ready" });
    expect(await ask(harness({ payoutSetup: false }))).toEqual({ state: "not_started" });
  });

  /** What the log says of a read Stripe did not answer. */
  const unread = (t: Harness) =>
    t.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["message"] === "payout_setup_unread")
      .map(({ level, failure, reason }) => ({ level, failure, reason }));

  it.each([
    // No answer in time, a 5xx, or one we cannot read; a 429; a 409.
    ["unavailable", undefined, "warn"],
    ["unavailable", "account_rate_limit_exceeded", "warn"],
    ["unavailable", "idempotency_error", "warn"],
    // A definite no: this account will not be read by asking again.
    ["invalid", "not_found", "error"],
    ["invalid", undefined, "error"],
  ] as const)(
    "Stripe does not say (%s, %s): unknown, asked once, its short code alone in the log (%s)",
    async (failure, code, level) => {
      const t = withAccount();
      t.stripe.failNext("getRecipientAccount", failure, code);
      expect(await ask(t)).toEqual({ state: "unknown" });
      expect(reads(t)).toBe(1);
      expect(unread(t)).toEqual([{ level, failure, reason: code ?? null }]);
      expect(t.logs.join("\n")).not.toMatch(/acct_/);
    },
  );

  it("a failure that is not Stripe's answer: unknown, and none of its text in the log", async () => {
    const t = withAccount();
    t.stripe.stripe.getRecipientAccount = ({ accountId }) =>
      Promise.reject(new Error(`cut off: owner@example.com ${accountId}`));
    expect(await ask(t)).toEqual({ state: "unknown" });
    expect(unread(t)).toEqual([{ level: "warn", failure: "error", reason: null }]);
    expect(t.logs.join("\n")).not.toMatch(/@|acct_/);
  });

  describe("one time limit over our own row and Stripe, inside the caller's 3 seconds", () => {
    /** The row's read takes this long. */
    const slowRow = (ms: number) => {
      const t = withAccount();
      const tx = t.deps.store.tx.bind(t.deps.store);
      t.deps.store.tx = async (...args) => {
        const row = await tx(...args);
        t.advance(ms);
        return row;
      };
      return t;
    };

    it("Stripe is given what the row's read left of 2 seconds", async () => {
      const t = slowRow(700);
      expect(await ask(t)).toEqual({ state: "ready" });
      expect(t.stripe.recipientReads).toEqual([{ accountId: ACCOUNT, timeoutMs: 1_300 }]);
      const quick = slowRow(0);
      await ask(quick);
      expect(quick.stripe.recipientReads).toEqual([{ accountId: ACCOUNT, timeoutMs: 2_000 }]);
    });

    it.each([2_000, 5_000])(
      "our own database took %i ms: UNAVAILABLE, and Stripe is not asked for a caller that may be gone",
      async (ms) => {
        const t = slowRow(ms);
        await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
        expect(t.stripe.calls).toEqual([]);
      },
    );

    it("a store with no account is answered however long its row took", async () => {
      const t = slowRow(5_000);
      expect(await ask(t, { vendorId: uuidv7() })).toEqual({ state: "not_started" });
    });
  });

  describe("one page view, through the client api-gateway calls with (which asks a failed read again)", () => {
    /** As services/api-gateway/src/upstream.ts makes it: the sdk's own time limit and retries. */
    const pageView = (t: Harness) => {
      let asked = 0;
      const client = createRpcClient(
        walletPaymentsMethods,
        {
          getPayoutSetup: (input: unknown, m: unknown) => {
            asked += 1;
            return t.h.getPayoutSetup(input, m);
          },
        },
        { caller: "api-gateway", methods: ["getPayoutSetup"] },
      );
      return {
        answer: () => client.getPayoutSetup({ actor: actor() }, meta()),
        asked: () => asked,
      };
    };

    /** The real adapter, over a network that answers this. */
    const over = (fetch: (init?: RequestInit) => Promise<Response>) => {
      const t = withAccount();
      let calls = 0;
      t.deps.stripe = stripeOverFetch({
        secretKey: FAKE_STRIPE_SECRET_KEY,
        fetch: (_input, init) => {
          calls += 1;
          return fetch(init);
        },
      });
      return { t, calls: () => calls };
    };
    const refusing = (status: number, code: string) => () =>
      Promise.resolve(new Response(JSON.stringify({ error: { code } }), { status }));
    const cutOff = (init?: RequestInit) =>
      new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });

    it.each<[string, (init?: RequestInit) => Promise<Response>]>([
      ["429", refusing(429, "account_rate_limit_exceeded")],
      ["500", refusing(500, "api_error")],
      ["409", refusing(409, "conflict")],
      ["404", refusing(404, "not_found")],
      ["400", refusing(400, "v1_account_instead_of_v2_account")],
      ["401", refusing(401, "api_key_expired")],
      ["a redirect", () => Promise.resolve(new Response(null, { status: 302 }))],
      ["an answer that is not JSON", () => Promise.resolve(new Response("<html>"))],
      ["another account", () => Promise.resolve(Response.json({ id: "acct_87654321" }))],
      ["a broken connection", () => Promise.reject(new Error("reset"))],
      ["no answer at all", cutOff],
    ])("Stripe answers with %s: one call to Stripe, and `unknown`", async (_name, fetch) => {
      const { t, calls } = over(fetch);
      const page = pageView(t);
      const started = Date.now();
      expect(await page.answer()).toEqual({ state: "unknown" });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect([page.asked(), calls()]).toEqual([1, 1]);
    });

    it("our own database is down: the client asks again, and Stripe is never asked", async () => {
      const t = withAccount();
      t.deps.store.tx = () => Promise.reject(new Error("no connection"));
      const page = pageView(t);
      await expect(page.answer()).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(page.asked()).toBe(3);
      expect(t.stripe.calls).toEqual([]);
    });
  });
});
