import { RPC, webInput } from "@heydovo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Answer } from "../src/lib/client";
import { MESSAGES, SUPPORT_EMAIL } from "../src/lib/i18n";
import {
  type Arrival,
  type BankCard,
  type PayoutSetup,
  SETUP_LINK,
  STRIPE_LINK,
  accessOf,
  arrivalOf,
  askPayoutSetup,
  bankCard,
  bankHref,
  noAccessText,
  openStripe,
  payoutSetup,
  payoutsProblem,
  stripePage,
} from "../src/lib/payouts";
import type { VendorStatus } from "../src/lib/vendor";

const URL_OK = "https://connect.stripe.com/setup/e/acct_made_up/abc";
const okAt = (url: unknown): Answer => ({
  ok: true,
  status: 200,
  body: { url, expiresAt: "2026-12-24T20:00:00.000Z" },
});
const ok = (): Answer => okAt(URL_OK);
const no = (status: number, code: string, requestId?: string): Answer => ({
  ok: false,
  status,
  code,
  requestId,
});
const OLD_CODE = no(403, "TWO_FACTOR_REQUIRED");

/** One press, with what each call is answered; `log` is everything it did, in order. */
async function press(answers: Answer[], code: "done" | "cancelled" = "done") {
  const log: string[] = [];
  const bodies: unknown[] = [];
  const end = await openStripe({
    key: "vp-key",
    post: (path, body) => {
      log.push(path);
      bodies.push(body);
      const answer = answers.shift();
      return answer === undefined
        ? Promise.reject(new Error("one call too many"))
        : Promise.resolve(answer);
    },
    ask: () => {
      log.push("code");
      return Promise.resolve(code);
    },
    renew: () => {
      log.push("renew");
      return Promise.resolve();
    },
  });
  return { end, log, bodies };
}

describe("a press on Continue to Stripe", () => {
  it("asks for one page, with nothing but the press's own key, and says where it is", async () => {
    const { end, log, bodies } = await press([ok()]);
    expect(end).toEqual({ kind: "go", url: URL_OK });
    expect(log).toEqual([STRIPE_LINK]);
    expect(bodies).toEqual([{ idempotencyKey: "vp-key" }]);
    // The contract's own web input: the gateway adds who asks and when they gave a code.
    const [service, method] = STRIPE_LINK.split("/").slice(2);
    expect([service, method]).toEqual(["wallet-payments-service", "createConnectOnboardingLink"]);
    const input = webInput(RPC["wallet-payments-service"].createConnectOnboardingLink);
    expect(input.safeParse({ idempotencyKey: crypto.randomUUID() }).success).toBe(true);
  });

  it("asks for a fresh code when the last one is too old, then once more under the same key", async () => {
    const { end, log, bodies } = await press([OLD_CODE, ok()]);
    expect(end).toEqual({ kind: "go", url: URL_OK });
    expect(log).toEqual([STRIPE_LINK, "code", STRIPE_LINK]);
    expect(bodies).toEqual([{ idempotencyKey: "vp-key" }, { idempotencyKey: "vp-key" }]);
  });

  it("sends nothing more when the person leaves the code", async () => {
    const { end, log } = await press([OLD_CODE], "cancelled");
    expect(end).toEqual({ kind: "cancelled" });
    expect(log).toEqual([STRIPE_LINK, "code"]);
  });

  it("never asks for a second code: refused again, it says so", async () => {
    const { end, log } = await press([OLD_CODE, OLD_CODE]);
    expect(end).toEqual({ kind: "refused", code: "TWO_FACTOR_REQUIRED", requestId: undefined });
    expect(log).toEqual([STRIPE_LINK, "code", STRIPE_LINK]);
  });

  it("renews a token from before the store applied, once, and only then takes no for an answer", async () => {
    const notOwner = no(403, "OWNER_ONLY", "r-2");
    expect((await press([notOwner, ok()])).log).toEqual([STRIPE_LINK, "renew", STRIPE_LINK]);
    const refused = await press([notOwner, notOwner]);
    expect(refused.end).toEqual({ kind: "refused", code: "OWNER_ONLY", requestId: "r-2" });
    expect(refused.log).toEqual([STRIPE_LINK, "renew", STRIPE_LINK]);
    // The new token's code can be an old one too.
    const both = await press([notOwner, OLD_CODE, ok()]);
    expect(both.end.kind).toBe("go");
    expect(both.log).toEqual([STRIPE_LINK, "renew", STRIPE_LINK, "code", STRIPE_LINK]);
  });

  it("does not repeat a lost, limited or refused call by itself", async () => {
    for (const answer of [
      no(0, "UNAVAILABLE"),
      no(503, "UNAVAILABLE", "r-3"),
      no(429, "RATE_LIMITED"),
      no(403, "FORBIDDEN"),
    ]) {
      const { end, log } = await press([answer]);
      expect(end).toMatchObject({ kind: "refused" });
      expect(log).toEqual([STRIPE_LINK]);
    }
  });

  it("is over when the session is", async () => {
    expect((await press([no(401, "SESSION_INVALID")])).end).toEqual({ kind: "ended" });
    expect((await press([OLD_CODE, no(401, "SESSION_INVALID")])).end).toEqual({ kind: "ended" });
  });
});

describe("the address it leaves for", () => {
  it("is Stripe's own, over https, as the wallet takes it", async () => {
    for (const url of [URL_OK, "https://accounts.stripe.com/r/abc#x"]) {
      expect(stripePage({ url })).toBe(url);
    }
    for (const url of [
      "http://connect.stripe.com/x",
      "https://connect.stripe.com",
      "https://connect.stripe.com.evil.example/x",
      "https://connect.stripe.com@evil.example/x",
      "https://connect.stripe.com:8443/x",
      "https://evil.example/https://connect.stripe.com/",
      " https://connect.stripe.com/x",
      "https://dashboard.stripe.com/x",
      "//connect.stripe.com/x",
      "javascript:alert(1)//https://connect.stripe.com/",
      "/en",
      "",
      42,
      undefined,
    ]) {
      expect(stripePage({ url }), String(url)).toBeUndefined();
      // An answer without one is no page to open, and nobody is sent anywhere.
      expect((await press([okAt(url)])).end).toMatchObject({
        kind: "refused",
        code: "UNAVAILABLE",
      });
    }
    for (const body of [null, "x", [], {}]) expect(stripePage(body)).toBeUndefined();
  });
});

describe("the way back", () => {
  it("is known by the wallet's two answers only", () => {
    expect(arrivalOf("?done=1")).toBe("done");
    expect(arrivalOf("?refresh=1")).toBe("refresh");
    for (const search of ["", "?done=0", "?done", "?refresh=true", "?x=1"]) {
      expect(arrivalOf(search), search).toBeUndefined();
    }
  });
});

const CONTRACT = RPC["wallet-payments-service"].getPayoutSetup;
const STATES = CONTRACT.output.shape.state.options;

describe("where the set-up stands, read strictly", () => {
  it("knows every word of the contract, and asks with nothing but the session", () => {
    expect(SETUP_LINK.split("/").slice(2)).toEqual(["wallet-payments-service", "getPayoutSetup"]);
    expect(webInput(CONTRACT).safeParse({}).success).toBe(true);
    expect(STATES).toHaveLength(6);
    for (const state of STATES) expect(payoutSetup({ state })).toEqual({ state });
  });

  it("keeps a deadline only with what it is for", () => {
    const dueBy = "2027-01-15T02:00:00.000Z";
    expect(payoutSetup({ state: "action_needed", dueBy })).toEqual({
      state: "action_needed",
      dueBy,
    });
    expect(payoutSetup({ state: "action_needed", dueBy: "2027-01-15T02:00:00Z" }).dueBy).toBe(
      "2027-01-15T02:00:00Z",
    );
    for (const state of STATES.filter((one) => one !== "action_needed")) {
      expect(payoutSetup({ state, dueBy })).toEqual({ state });
    }
    // A field added to the contract later changes nothing here.
    expect(payoutSetup({ state: "ready", added: 1 })).toEqual({ state: "ready" });
  });

  it("takes anything else for not known, and never for ready", () => {
    for (const body of [
      ...[null, undefined, "ready", 1, true, [], ["ready"], {}, { items: [] }],
      ...[{ state: "" }, { state: "Ready" }, { state: " ready" }, { state: ["ready"] }],
      ...[{ state: true }, { state: null }, { state: "refused" }, { state: "constructor" }],
      { ready: true },
      ...["soon", "", "1", "2027-01-15", "2027-01-15T02:00:00-05:00", 1_799_884_800, null].map(
        (dueBy) => ({ state: "action_needed", dueBy }),
      ),
      // Nor is one that says ready beside a time that cannot be read.
      ...["soon", 42, null].map((dueBy) => ({ state: "ready", dueBy })),
    ]) {
      expect(payoutSetup(body), JSON.stringify(body)).toEqual({ state: "unknown" });
    }
  });
});

describe("asking where it stands", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const answered = (state: string): Answer => ({ ok: true, status: 200, body: { state } });
  async function ask(...answers: Answer[]) {
    const log: string[] = [];
    const end = await askPayoutSetup({
      post: (path) => {
        log.push(path);
        const answer = answers.shift();
        return answer === undefined
          ? Promise.reject(new Error("one call too many"))
          : Promise.resolve(answer);
      },
      renew: () => {
        log.push("renew");
        return Promise.resolve();
      },
    });
    return { end, log };
  }

  it("is one request", async () => {
    expect(await ask(answered("ready"))).toEqual({ end: { state: "ready" }, log: [SETUP_LINK] });
  });

  it("renews a token from before the store applied, once, and asks once more", async () => {
    const notOwner = no(403, "OWNER_ONLY");
    const twice = [SETUP_LINK, "renew", SETUP_LINK];
    expect(await ask(notOwner, answered("in_review"))).toEqual({
      end: { state: "in_review" },
      log: twice,
    });
    expect(await ask(notOwner, notOwner)).toEqual({ end: { state: "refused" }, log: twice });
  });

  it("is over when the session is", async () => {
    expect((await ask(no(401, "SESSION_INVALID"))).end).toBe("ended");
    expect((await ask(no(403, "OWNER_ONLY"), no(401, "SESSION_INVALID"))).end).toBe("ended");
  });

  it("says refused for any other no, and not known for whatever else, without asking again", async () => {
    for (const [answer, state] of [
      [no(403, "FORBIDDEN"), "refused"],
      [no(403, "SOMETHING_NEW"), "refused"],
      [no(429, "RATE_LIMITED"), "unknown"],
      [no(404, "NOT_FOUND"), "unknown"],
      [no(500, "UNAVAILABLE"), "unknown"],
      [no(503, "UNAVAILABLE"), "unknown"],
      [no(0, "UNAVAILABLE"), "unknown"],
      [answered("paid"), "unknown"],
    ] as const) {
      expect(await ask(answer), answer.ok ? "paid" : answer.code).toEqual({
        end: { state },
        log: [SETUP_LINK],
      });
    }
  });

  it("does not wait for ever: ten seconds, then not known, and the late answer is let go", async () => {
    vi.useFakeTimers();
    let answer: (one: Answer) => void = () => undefined;
    const ends: unknown[] = [];
    void askPayoutSetup({
      post: () => new Promise((resolve) => (answer = resolve)),
      renew: () => Promise.reject(new Error("not asked for")),
    }).then((end) => ends.push(end));
    await vi.advanceTimersByTimeAsync(9_900);
    expect(ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(ends).toEqual([{ state: "unknown" }]);
    answer(answered("ready"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ends).toHaveLength(1);
  });

  it("asks nothing more once it has given up: a late no is not renewed", async () => {
    vi.useFakeTimers();
    let answer: (one: Answer) => void = () => undefined;
    const log: string[] = [];
    const end = askPayoutSetup({
      post: (path) => {
        log.push(path);
        return new Promise((resolve) => (answer = resolve));
      },
      renew: () => {
        log.push("renew");
        return Promise.resolve();
      },
    });
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await end).toEqual({ state: "unknown" });
    answer(no(403, "OWNER_ONLY"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual([SETUP_LINK]);
  });

  it("asks nothing more when it gives up while the session is renewed", async () => {
    vi.useFakeTimers();
    let renewed: () => void = () => undefined;
    const log: string[] = [];
    const end = askPayoutSetup({
      post: (path) => {
        log.push(path);
        return Promise.resolve(no(403, "OWNER_ONLY"));
      },
      renew: () => new Promise((resolve) => (renewed = resolve)),
    });
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await end).toEqual({ state: "unknown" });
    renewed();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual([SETUP_LINK]);
  });

  it("leaves no clock running once it is answered", async () => {
    vi.useFakeTimers();
    await ask(answered("ready"));
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** What the page says and offers, for a store that is open and one that is still setting up. */
const cardOf = (
  lang: "en" | "fr",
  setup: PayoutSetup,
  { arrival, isNotOpenYet = false }: { arrival?: Arrival; isNotOpenYet?: boolean } = {},
): BankCard => bankCard(lang, setup, { arrival, isNotOpenYet, timezone: "America/Toronto" });
const ARRIVALS = [undefined, "done", "refresh"] as const;
const NOT_OPEN = { isNotOpenYet: true };

describe.each(["en", "fr"] as const)("what each state says and offers (%s)", (lang) => {
  const t = MESSAGES[lang];
  const offers = ({ next, quiet }: BankCard) => [next, ...quiet];
  const says = ({ title, body }: BankCard) => `${title} ${body}`;

  it("not started: the card as it was, with one way on", () => {
    expect(cardOf(lang, { state: "not_started" })).toEqual({
      title: t.payoutsSetUp,
      body: `${t.payoutsBody} ${t.payoutsNeed} ${t.payoutsStripeOnly}`,
      next: "open",
      quiet: [],
    });
    // Nothing was begun, whatever the address says.
    expect(cardOf(lang, { state: "not_started" }, { arrival: "done" }).title).toBe(t.payoutsSetUp);
    expect(cardOf(lang, { state: "not_started" }, { arrival: "refresh" })).toEqual({
      ...{ title: t.payoutsExpiredTitle, body: t.payoutsExpiredBody },
      ...{ next: "open", quiet: [] },
    });
  });

  it("refused: the card as it was, the way back included", () => {
    const refused = { state: "refused" } as const;
    expect(cardOf(lang, refused)).toEqual(cardOf(lang, { state: "not_started" }));
    expect(cardOf(lang, refused, { arrival: "refresh" }).title).toBe(t.payoutsExpiredTitle);
    const back = { title: t.payoutsBackTitle, body: t.payoutsBackBody, quiet: ["again"] };
    expect(cardOf(lang, refused, { arrival: "done" })).toEqual({ ...back, next: undefined });
    expect(cardOf(lang, refused, { arrival: "done", ...NOT_OPEN })).toEqual({
      ...back,
      next: "home",
    });
  });

  it("action needed: what is missing is on Stripe, by its date when there is one", () => {
    const needs = { state: "action_needed" } as const;
    for (const arrival of [undefined, "done"] as const) {
      const card = cardOf(lang, needs, { arrival, ...NOT_OPEN });
      expect(card).toEqual({
        ...{ title: t.payoutsNeedsTitle, body: t.payoutsNeedsBody },
        ...{ next: "open", quiet: [] },
      });
    }
    const due = { ...needs, dueBy: "2027-01-15T02:00:00.000Z" };
    // Two in the morning in UTC is still the evening before at the store.
    const day = lang === "en" ? "January\u00a014,\u00a02027" : "14\u00a0janvier\u00a02027";
    expect(cardOf(lang, due).body).toBe(t.payoutsNeedsBy.replace("{date}", day));
    // Stripe's hour can be early that day, so finishing during it can be late.
    expect(t.payoutsNeedsBy).toMatch(lang === "en" ? /before {date}/ : /avant le {date}/);
    const first = lang === "en" ? "January\u00a01,\u00a02027" : "1er\u00a0janvier\u00a02027";
    const newYear = { ...needs, dueBy: "2027-01-01T17:00:00Z" };
    expect(cardOf(lang, newYear).body).toBe(t.payoutsNeedsBy.replace("{date}", first));
    // Nobody can say the store's own day without its zone: no date rather than another one.
    const nowhere = { arrival: undefined, isNotOpenYet: false, timezone: undefined };
    expect(bankCard(lang, due, nowhere).body).toBe(t.payoutsNeedsBody);
    const expired = cardOf(lang, due, { arrival: "refresh" });
    expect(expired.title).toBe(t.payoutsExpiredTitle);
    expect(expired.body).toContain(t.payoutsExpiredBody);
    expect(expired.body).toContain(day);
    expect(offers(expired)).toEqual(["open"]);
  });

  it("in review: nothing to do here, so no next step but a new store's own", () => {
    const review = { state: "in_review" } as const;
    for (const arrival of ARRIVALS) {
      const card = cardOf(lang, review, { arrival });
      expect(card).toEqual({
        ...{ title: t.payoutsReviewTitle, body: t.payoutsReviewBody },
        ...{ next: undefined, quiet: ["check", "again"] },
      });
      expect(offers(cardOf(lang, review, { arrival, ...NOT_OPEN }))).toEqual([
        ...["home", "check", "again"],
      ]);
      // No promise about how long Stripe takes.
      expect(says(card)).not.toMatch(/\d|minute|hour|heure|day|jour|soon|bientôt|shortly/i);
    }
  });

  it("ready: set up, the one state that says so", () => {
    for (const arrival of ARRIVALS) {
      expect(cardOf(lang, { state: "ready" }, { arrival })).toEqual({
        ...{ title: t.payoutsReadyTitle, body: t.payoutsReadyBody, isDone: true },
        ...{ next: undefined, quiet: ["again"] },
      });
      expect(cardOf(lang, { state: "ready" }, { arrival, ...NOT_OPEN }).next).toBe("home");
    }
    // Money is never promised a date.
    expect(t.payoutsReadyBody).not.toMatch(/\d|day|week|month|jour|semaine|mois/i);
  });

  it("blocked: support, and no way to Stripe", () => {
    for (const arrival of ARRIVALS) {
      const card = cardOf(lang, { state: "blocked" }, { arrival, ...NOT_OPEN });
      expect(card.title).toBe(t.payoutsBlockedTitle);
      expect(card.body).toContain(SUPPORT_EMAIL);
      expect(offers(card)).toEqual(["support"]);
    }
  });

  it("not known: check again first, and Stripe can still be opened", () => {
    const unknown = { state: "unknown" } as const;
    const card = cardOf(lang, unknown);
    expect(card).toEqual({
      ...{ title: t.payoutsUnknownTitle, body: t.payoutsUnknownBody },
      ...{ next: "check", quiet: ["open"] },
    });
    // The way they came is all the page knows then, so it says that too.
    for (const [arrival, title] of [
      ["done", t.payoutsBackTitle],
      ["refresh", t.payoutsExpiredTitle],
    ] as const) {
      expect(cardOf(lang, unknown, { arrival })).toEqual({
        ...card,
        title,
        body: `${t.payoutsUnknownTitle}. ${t.payoutsUnknownBody}`,
      });
    }
  });

  it("claims it is set up for ready alone, and never shows a code, an id or an empty word", () => {
    const claims = /\bis set up|est configuré|has what it needs|a ce qu'il lui faut/i;
    for (const state of [...STATES, "refused"] as const) {
      for (const arrival of ARRIVALS) {
        for (const isNotOpenYet of [true, false]) {
          const card = cardOf(lang, { state }, { arrival, isNotOpenYet });
          expect(claims.test(says(card)), `${state} ${String(arrival)}`).toBe(state === "ready");
          expect(card.isDone === true, state).toBe(state === "ready");
          expect(says(card)).not.toMatch(/[{}_]|acct|undefined/);
        }
      }
    }
  });
});

describe("who is offered it", () => {
  const STATUSES: VendorStatus[] = [
    "applied",
    "under_review",
    "approved",
    "paused",
    "rejected",
    "closed",
  ];

  it("is the owner of every store the wallet opens it for: before approval too, never a rejected or closed one", () => {
    const access = (isOwner: boolean) =>
      Object.fromEntries(STATUSES.map((status) => [status, accessOf({ status, isOwner })]));
    expect(access(true)).toEqual({
      ...{ applied: "open", under_review: "open", approved: "open", paused: "open" },
      ...{ rejected: "rejected", closed: "closed" },
    });
    expect(new Set(Object.values(access(false)))).toEqual(new Set(["owner"]));
  });

  it.each(["en", "fr"] as const)("%s: anyone else is told why, with no button", (lang) => {
    const texts = (["owner", "closed", "rejected"] as const).map((a) => noAccessText(lang, a));
    expect(new Set(texts.map((x) => x.title)).size).toBe(3);
    for (const { title, body } of texts) expect(`${title}${body}`).not.toMatch(/[{}]/);
    // Under "Your application wasn't approved", "its" would be the application's.
    for (const { body } of texts) expect(body).not.toMatch(/^(Its|Son) /);
  });

  it("is linked for the owner alone, and only while the page is on", () => {
    const store = { status: "approved", isOwner: true } as const;
    expect(bankHref("fr", store, true)).toBe("/fr/settings/payouts");
    expect(bankHref("fr", store, false)).toBeUndefined();
    expect(bankHref("fr", { ...store, isOwner: false }, true)).toBeUndefined();
    expect(bankHref("fr", { ...store, status: "closed" }, true)).toBeUndefined();
    // The tests are built without the flag, as staging is.
    expect(bankHref("en", store)).toBeUndefined();
  });
});

describe("the words", () => {
  it.each(["en", "fr"] as const)("%s: a refusal says what the person can do", (lang) => {
    const t = MESSAGES[lang];
    expect(payoutsProblem(lang, "RATE_LIMITED", "r-1")).toEqual({ title: t.errRateLimited });
    // Only this portal's Worker says OWNER_ONLY, and only of someone who is not the owner.
    expect(payoutsProblem(lang, "OWNER_ONLY", "r-1")).toEqual({ title: t.errPayoutsOwner });
    // The wallet's FORBIDDEN can be the owner's own: a store closed or rejected since the page
    // opened. It never says "you are not the owner", nor that a minute will help.
    expect(payoutsProblem(lang, "FORBIDDEN", "r-1")).toEqual({
      title: t.errPayoutsRefused,
      detail: payoutsProblem(lang, "UNAVAILABLE", "r-1").detail,
      ref: "r-1",
    });
    expect(payoutsProblem(lang, "FORBIDDEN", undefined)).toEqual({ title: t.errPayoutsRefused });
    for (const code of ["UNAVAILABLE", "TWO_FACTOR_REQUIRED", "SOMETHING_NEW", "constructor"]) {
      const { title, detail, ref } = payoutsProblem(lang, code, "r-1");
      expect([title, ref], code).toEqual([t.errPayoutsOpen, "r-1"]);
      expect(detail).toContain("@");
    }
    // Never reached the Worker: there is no reference to give.
    expect(payoutsProblem(lang, "UNAVAILABLE", undefined)).toEqual({ title: t.errPayoutsOpen });
  });

  it("claims nothing the page cannot know: not that the account is connected, ready or checked", () => {
    // The two that are said only when Stripe has it all ("ready", above) are the exception.
    const words = (["en", "fr"] as const).flatMap((lang) =>
      Object.entries(MESSAGES[lang]).filter(
        ([key]) => /payouts|bank/i.test(key) && !/^payoutsReady(Title|Body)$/.test(key),
      ),
    );
    expect(words.length).toBeGreaterThan(20);
    for (const [key, text] of words) {
      expect(text, key).not.toMatch(
        /connected|onboarding|all set|verified|saved|complete|\bis set up|is ready|connecté|vérifié|enregistré|configuré|relié|terminé|tout est prêt|—/i,
      );
      expect(text, key).not.toMatch(/\bKYC\b|\bConnect\b/);
    }
  });
});
