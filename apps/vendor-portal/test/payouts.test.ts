import { RPC, webInput } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import type { Answer } from "../src/lib/client";
import { MESSAGES } from "../src/lib/i18n";
import {
  STRIPE_LINK,
  accessOf,
  arrivalOf,
  bankHref,
  noAccessText,
  openStripe,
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
    const words = (["en", "fr"] as const).flatMap((lang) =>
      Object.entries(MESSAGES[lang]).filter(([key]) => /payouts|bank/i.test(key)),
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
