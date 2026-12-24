"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type ReactNode, type SyntheticEvent, useEffect, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL, errorText } from "../lib/i18n";
import { claimDevice } from "../lib/steps";
import { createTurnstile } from "../lib/turnstile";

/**
 * Inlined at build time (docs/ENV.md: a public value). Empty means no sign-in can be made, so a
 * staging or production build without it is refused (next.config.ts, src/config/site-key.ts).
 */
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";

/** Enough of an address to be worth sending; the server decides the rest. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Step = "email" | "password" | "locked";

/**
 * Steps (a) and (b) of sign-in, one plain question each (the owner's choice of 2026-12-08: Uber's
 * sign-in pattern), in one form. (a) asks for the email and sends nothing: whatever the address,
 * it always goes on to (b), so the page cannot tell anyone whether an account exists. (b) asks
 * for the password and makes the one call, `/auth/sign-in`, with both values and an invisible
 * Turnstile check (Supabase Auth verifies its token). The email stays in this page's memory,
 * never in the address. The password is a native input inside Astryx's Field, because a
 * controlled input's value is mirrored into the DOM's `value` attribute (the secure pages' PIN
 * precedent). One message for a wrong email or a wrong password (docs/AUTH.md §3).
 * `locked`: the code step ended after 5 wrong codes (`?r=codes`): say what happened and what to do.
 */
export function SignInForm({
  lang,
  notice,
  locked,
}: {
  lang: Lang;
  notice: string | undefined;
  locked: boolean;
}): ReactNode {
  const t = MESSAGES[lang];
  const [step, setStep] = useState<Step>(locked ? "locked" : "email");
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const widget = useRef<HTMLDivElement>(null);
  const solve = useRef<(() => Promise<string>) | undefined>(undefined);
  const passwordId = useId();
  const errorId = useId();

  useEffect(() => {
    if (widget.current !== null && solve.current === undefined) {
      solve.current = createTurnstile({
        siteKey: SITE_KEY,
        container: widget.current,
        locale: lang,
      });
    }
  }, [lang, step]);

  // shortcut: a tab open since before D-242 can still hold the list of whoever was signed in. Every
  // way a session ends leads here. Take this out once D-242 has been live for a week.
  useEffect(() => {
    try {
      window.sessionStorage.removeItem("vp-import");
    } catch {
      // Storage refused: nothing was kept there either.
    }
  }, []);

  // Each new step puts the cursor in its one field (not on first load: the page opens calm).
  useEffect(() => {
    if (!moved) return;
    if (step === "email") emailInput.current?.focus();
    if (step === "password") password.current?.focus();
  }, [step, moved]);

  // A refused email or password: back into the field, after Astryx has drawn the message under
  // it (the field's input is drawn anew with its status, so a focus made before is lost).
  useEffect(() => {
    if (emailError !== undefined) emailInput.current?.focus();
  }, [emailError]);

  useEffect(() => {
    if (error !== undefined) password.current?.focus();
  }, [error]);

  const go = (next: Step): void => {
    setMoved(true);
    setStep(next);
  };

  const toPassword = (): void => {
    const value = email.trim();
    if (value === "") {
      setEmailError(t.errEmail);
      emailInput.current?.focus();
      return;
    }
    if (!EMAIL_SHAPE.test(value)) {
      setEmailError(t.errEmailFormat);
      emailInput.current?.focus();
      return;
    }
    setEmail(value);
    setEmailError(undefined);
    setError(undefined);
    go("password");
  };

  const signIn = async (): Promise<void> => {
    const pass = password.current?.value ?? "";
    if (pass === "") {
      setError(t.errPassword);
      password.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    let turnstileToken: string;
    try {
      turnstileToken = await (solve.current ?? (() => Promise.reject(new Error("no widget"))))();
    } catch {
      setBusy(false);
      setError(t.errCaptcha);
      return;
    }
    const answer = await post("/auth/sign-in", { email, password: pass, turnstileToken });
    if (answer.ok) {
      await claimDevice(window.localStorage, email);
      // A sign-up left before its authenticator was set up resumes there (D-203).
      const enrol = (answer.body as { next?: unknown } | null)?.next === "enrol";
      window.location.assign(`/${lang}/${enrol ? "sign-up/authenticator" : "sign-in/2fa"}`);
      return;
    }
    setBusy(false);
    setError(errorText(lang, answer.code));
    if (password.current !== null) {
      password.current.value = "";
      password.current.focus();
    }
  };

  const help = (lead: string): ReactNode => (
    <Text as="p" color="secondary" className="vp-help">
      {lead}{" "}
      <Link href={`mailto:${SUPPORT_EMAIL}`} label={SUPPORT_EMAIL}>
        {SUPPORT_EMAIL}
      </Link>
    </Text>
  );

  if (step === "locked") {
    return (
      <section className="vp-form" data-step={step} aria-labelledby="vp-title">
        <Heading level={1} id="vp-title" className="vp-title">
          {t.lockedTitle}
        </Heading>
        <Text as="p" className="vp-lede">
          {t.noticeCodes}
        </Text>
        <Button
          className="vp-main-action"
          label={t.signInAgain}
          variant="primary"
          size="lg"
          onClick={() => {
            // The reason is spent: a reload now opens on the email, not on this panel again.
            window.history.replaceState(null, "", `/${lang}/sign-in`);
            go("email");
          }}
        />
        {help(t.lockedHelp)}
      </section>
    );
  }

  return (
    <form
      className="vp-form"
      data-step={step}
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        if (step === "email") toPassword();
        else void signIn();
      }}
    >
      <Heading level={1} id="vp-title" className="vp-title">
        {step === "email" ? t.signInTitle : t.passwordTitle}
      </Heading>
      {step === "email" ? (
        <>
          {notice === undefined || moved ? null : (
            <Banner className="vp-notice" status="info" title={notice} />
          )}
          <div className="vp-field-lg">
            <TextInput
              ref={emailInput}
              label={t.emailLabel}
              type="email"
              value={email}
              onChange={(value) => {
                setEmail(value);
                if (emailError !== undefined) setEmailError(undefined);
              }}
              autoComplete="username"
              inputMode="email"
              autoCapitalize="none"
              hasAutoCorrect={false}
              hasSpellCheck={false}
              size="lg"
              {...(emailError === undefined
                ? {}
                : { status: { type: "error", message: emailError }, statusVariant: "detached" })}
            />
          </div>
          <Button
            className="vp-main-action"
            label={t.continueButton}
            variant="primary"
            size="lg"
            type="submit"
          />
          {/* The way in for a new store (D-203): beside the one thing this screen asks. */}
          <Text as="p" color="secondary" className="vp-help vp-switch">
            {t.signUpLead}{" "}
            <Link href={`/${lang}/sign-up`} label={t.signUpLink}>
              {t.signUpLink}
            </Link>
          </Text>
        </>
      ) : (
        <>
          <div className="vp-who">
            <Text as="span" className="vp-who__email">
              {email}
            </Text>
            <Link
              label={t.changeEmailLabel}
              isDisabled={busy}
              onClick={() => {
                setError(undefined);
                go("email");
              }}
            >
              {t.changeEmail}
            </Link>
          </div>
          {/* The address for password managers, which save it with the password. */}
          <input
            className="vp-hidden-user"
            type="email"
            name="username"
            autoComplete="username"
            value={email}
            readOnly
            tabIndex={-1}
          />
          <Field
            label={t.passwordLabel}
            inputID={passwordId}
            isDisabled={busy}
            {...(error === undefined
              ? {}
              : {
                  status: { type: "error", message: error, messageID: errorId },
                  statusVariant: "detached",
                })}
          >
            <input
              id={passwordId}
              ref={password}
              className="vp-input"
              type="password"
              autoComplete="current-password"
              disabled={busy}
              aria-invalid={error === undefined ? undefined : true}
              aria-describedby={error === undefined ? undefined : errorId}
            />
          </Field>
          <Button
            className="vp-main-action"
            label={t.signInButton}
            variant="primary"
            size="lg"
            type="submit"
            isLoading={busy}
          />
        </>
      )}
      {/* Turnstile's (invisible) widget: kept across (a) and (b), run once, at (b). */}
      <div ref={widget} className="vp-turnstile" />
      {help(t.trouble)}
    </form>
  );
}
