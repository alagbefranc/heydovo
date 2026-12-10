import { describe, expect, it } from "vitest";

import {
  MESSAGES,
  SUPPORT_EMAIL,
  applyErrorText,
  errorText,
  isLang,
  noticeText,
  signUpErrorText,
  statusText,
} from "../src/lib/i18n";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("MESSAGES", () => {
  const en = MESSAGES.en as Record<string, string>;
  const fr = MESSAGES.fr as Record<string, string>;

  it("has the same keys in English and French", () => {
    expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(Object.keys(MESSAGES.en))("%s: not blank, same placeholders in both", (key) => {
    expect(en[key]?.trim()).not.toBe("");
    expect(fr[key]?.trim()).not.toBe("");
    expect(placeholders(fr[key] ?? "")).toEqual(placeholders(en[key] ?? ""));
  });

  it("French puts a no-break space (U+00A0) before ? ! : ; and never a plain one", () => {
    for (const [key, value] of Object.entries(fr)) {
      expect(value, key).not.toMatch(/ [?!:;»]/);
      expect(value, key).not.toMatch(/« /);
    }
  });

  it("no copy asks anyone to type a command word, and none carries an emoji", () => {
    for (const value of [...Object.values(en), ...Object.values(fr)]) {
      expect(value).not.toMatch(/\b(reply|type|répondez|tapez)\s+[A-Z]{2,}\b/);
      expect(value).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });
});

describe("what a refusal says", () => {
  it("is one message for a wrong email and a wrong password (AUTH.md §3)", () => {
    expect(errorText("en", "INVALID_CREDENTIALS")).toBe(MESSAGES.en.errCredentials);
    expect(MESSAGES.en.errCredentials).not.toMatch(/password is wrong|no account|not found/i);
  });

  it("says a wrong code without ending the sign-in", () => {
    expect(errorText("en", "CODE_INVALID")).toBe(MESSAGES.en.errCode);
  });

  it("says Supabase or the gateway is down without signing anyone out", () => {
    expect(errorText("fr", "UNAVAILABLE")).toBe(MESSAGES.fr.errUnavailable);
    expect(errorText("en", "SOMETHING_NEW")).toBe(MESSAGES.en.errUnavailable);
  });
});

describe("notices on the sign-in page", () => {
  it("names the 12-hour idle sign-out", () => {
    expect(noticeText("en", "idle")).toMatch(/12 hours/);
    expect(noticeText("fr", "idle")).toMatch(/12\u00a0heures/);
  });

  it("knows only its own reasons", () => {
    expect(noticeText("en", "ended")).toBe(MESSAGES.en.noticeEnded);
    expect(noticeText("en", "out")).toBe(MESSAGES.en.noticeOut);
    expect(noticeText("en", "<script>")).toBeUndefined();
    expect(noticeText("en", undefined)).toBeUndefined();
  });
});

describe("the store's status, in words", () => {
  it("has a word for every vendor status", () => {
    for (const s of ["applied", "under_review", "approved", "paused", "rejected", "closed"]) {
      expect(statusText("en", s)).toBeTruthy();
      expect(statusText("fr", s)).toBeTruthy();
    }
  });

  it("is a language check, too", () => {
    expect(isLang("en")).toBe(true);
    expect(isLang("fr")).toBe(true);
    expect(isLang("de")).toBe(false);
  });
});

describe("what a refused application says (step 1, D-023)", () => {
  it("names the cause it knows, with support where only a person can help", () => {
    expect(applyErrorText("en", "VALIDATION_FAILED")).toBe(MESSAGES.en.errApplyFields);
    expect(applyErrorText("fr", "CAPTCHA_FAILED")).toBe(MESSAGES.fr.errApplyCaptcha);
    expect(applyErrorText("en", "RATE_LIMITED")).toBe(MESSAGES.en.errRateLimited);
    expect(applyErrorText("en", "CONFLICT")).toContain(SUPPORT_EMAIL);
  });

  it("says anything else is worth a retry, and that nothing was lost", () => {
    expect(applyErrorText("en", "UNAVAILABLE")).toBe(MESSAGES.en.errApplyUnavailable);
    expect(applyErrorText("fr", "SOMETHING_NEW")).toBe(MESSAGES.fr.errApplyUnavailable);
  });
});

describe("sign-up refusals in words", () => {
  it("names a weak password, a bad address, a wrong emailed code, Turnstile and the rate limit", () => {
    expect(signUpErrorText("en", "WEAK_PASSWORD")).toBe(MESSAGES.en.errWeakPassword);
    expect(signUpErrorText("fr", "EMAIL_INVALID")).toBe(MESSAGES.fr.errEmailFormat);
    expect(signUpErrorText("en", "CODE_INVALID")).toBe(MESSAGES.en.errEmailCode);
    expect(signUpErrorText("en", "CAPTCHA_FAILED")).toBe(MESSAGES.en.errCaptchaSignUp);
    expect(signUpErrorText("fr", "RATE_LIMITED")).toBe(MESSAGES.fr.errRateLimited);
  });

  it("never says an address is taken: anything else is 'try again in a minute'", () => {
    for (const code of ["UNAVAILABLE", "INVALID_CREDENTIALS", "SOMETHING_NEW"]) {
      expect(signUpErrorText("en", code)).toBe(MESSAGES.en.errSignUpUnavailable);
    }
    const words = Object.values(MESSAGES.en).join(" ").toLowerCase();
    expect(words).not.toMatch(/already (registered|taken|in use)|email (is )?taken/);
  });
});
