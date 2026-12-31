"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Field } from "@astryxdesign/core/Field";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type ReactNode, type SyntheticEvent, useEffect, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { fieldStatus } from "../lib/field-status";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill, signUpErrorText } from "../lib/i18n";
import { claimDevice } from "../lib/steps";
import { TurnstileSilent } from "../lib/turnstile";
import { useTypedEarly } from "../lib/typed-early";
import { CodeBoxes } from "./CodeBoxes";
import { HumanCheck, useHumanCheck } from "./HumanCheck";

/** Enough of an address to be worth sending; the server decides the rest. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** docs/AUTH.md §3; the Worker and Supabase check it again. */
const MIN_PASSWORD_CHARS = 12;

type Step = "email" | "password" | "code";

/**
 * Sign-up's first three questions, one per screen, in sign-in's pattern (D-176, D-203): (a) the
 * email, which sends nothing; (b) a password, which makes the one `/auth/sign-up` call with an
 * invisible Turnstile check (Supabase emails a 6-digit code); (c) that code, sent with the email
 * and password to `/auth/sign-up/confirm`. The page says the same whether or not the address
 * already has an account: it always goes on to (c), and an address that has one simply gets no
 * code. The email and password stay in this page's memory (never the address bar or storage);
 * a reload starts again at (a), and asking again within a minute still accepts the first code.
 * Then the authenticator step on its own page (`EnrolForm`).
 */
export function SignUpForm({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [codeError, setCodeError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState(false);
  const [shown, setShown] = useState(false);
  const [resent, setResent] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const emailInput = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  /** The password between (b) and (c): the confirm call sets it again under the new session. */
  const chosen = useRef("");
  const code = useRef("");
  /**
   * The emailed code was accepted but Supabase refused the password: the Worker keeps that proven
   * session (15 minutes), and the next password goes straight to it, with no new code.
   */
  const proved = useRef(false);
  const sending = useRef(false);
  const human = useHumanCheck(lang);
  useTypedEarly(emailInput, setEmail);
  const passwordId = useId();
  const hintId = useId();
  const errorId = useId();
  const sentId = useId();

  // Each new step puts the cursor in its one field (not on first load: the page opens calm).
  useEffect(() => {
    if (!moved) return;
    if (step === "email") emailInput.current?.focus();
    if (step === "password") password.current?.focus();
  }, [step, moved]);

  // A refused email or password: back into the field once the message is drawn, as SignInForm does.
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

  const captchaText = (failed: unknown): string =>
    failed instanceof TurnstileSilent
      ? `${t.errCaptchaSignUp} ${t.errCaptchaSilent}`
      : t.errCaptchaSignUp;

  const toPassword = (): void => {
    const value = email.trim();
    if (value === "" || !EMAIL_SHAPE.test(value)) {
      setEmailError(value === "" ? t.errEmail : t.errEmailFormat);
      emailInput.current?.focus();
      return;
    }
    setEmail(value);
    setEmailError(undefined);
    setError(undefined);
    go("password");
  };

  const create = async (): Promise<void> => {
    const pass = password.current?.value ?? "";
    if (pass.length < MIN_PASSWORD_CHARS) {
      setError(pass === "" ? t.errPassword : t.errPasswordShort);
      password.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    if (proved.current) {
      chosen.current = pass;
      const answer = await sendConfirm();
      if (answer.ok) {
        window.location.assign(`/${lang}/sign-up/authenticator`);
        return;
      }
      setBusy(false);
      // A refused code here means the 15 minutes ran out: only support can finish this account.
      setError(
        answer.code === "CODE_INVALID"
          ? fill(t.errSignUpExpired, { email: SUPPORT_EMAIL })
          : signUpErrorText(lang, answer.code),
      );
      return;
    }
    let turnstileToken: string;
    try {
      turnstileToken = await human.token();
    } catch (failed) {
      setBusy(false);
      setError(captchaText(failed));
      return;
    }
    const answer = await post("/auth/sign-up", { email, password: pass, turnstileToken });
    setBusy(false);
    if (answer.ok) {
      chosen.current = pass;
      setCodeError(undefined);
      setResent(false);
      go("code");
      return;
    }
    if (answer.code === "EMAIL_INVALID") {
      go("email");
      setEmailError(t.errEmailFormat);
      return;
    }
    setError(signUpErrorText(lang, answer.code));
  };

  const sendConfirm = (): ReturnType<typeof post> =>
    post("/auth/sign-up/confirm", { email, password: chosen.current, code: code.current });

  const confirm = async (): Promise<void> => {
    if (sending.current) return;
    if (!/^\d{6}$/.test(code.current)) {
      setCodeError(t.errEmailCodeFormat);
      return;
    }
    sending.current = true;
    setBusy(true);
    setCodeError(undefined);
    setResent(false);
    const answer = await sendConfirm();
    if (answer.ok) {
      chosen.current = "";
      await claimDevice(window.localStorage, email);
      window.location.assign(`/${lang}/sign-up/authenticator`);
      return;
    }
    sending.current = false;
    setBusy(false);
    if (answer.code === "WEAK_PASSWORD") {
      // The code was right; the password was not accepted. Back to it, the code kept.
      proved.current = true;
      go("password");
      setError(signUpErrorText(lang, answer.code));
      return;
    }
    setCodeError(signUpErrorText(lang, answer.code));
    // The code was right and is spent; only the password is left to set: the same boxes again.
    if (answer.code === "PASSWORD_NOT_SET") return;
    code.current = "";
    setResetKey((k) => k + 1);
  };

  const resend = async (): Promise<void> => {
    setBusy(true);
    setCodeError(undefined);
    setResent(false);
    let answer: Awaited<ReturnType<typeof post>>;
    try {
      answer = await post("/auth/sign-up/resend", { email, turnstileToken: await human.token() });
    } catch (failed) {
      setBusy(false);
      setCodeError(captchaText(failed));
      return;
    }
    setBusy(false);
    if (answer.ok) setResent(true);
    else setCodeError(signUpErrorText(lang, answer.code));
  };

  const who = (
    <div className="vp-who">
      <Text as="span" className="vp-who__email">
        {email}
      </Text>
      <Link
        label={t.changeEmailLabel}
        isDisabled={busy}
        onClick={() => {
          setError(undefined);
          chosen.current = "";
          code.current = "";
          proved.current = false;
          go("email");
        }}
      >
        {t.changeEmail}
      </Link>
    </div>
  );

  return (
    <form
      className="vp-form"
      data-step={step}
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        if (step === "email") toPassword();
        else if (step === "password") void create();
        else void confirm();
      }}
    >
      <Heading level={1} id="vp-title" className="vp-title">
        {step === "email"
          ? t.signUpTitle
          : step === "password"
            ? t.newPasswordTitle
            : t.emailCodeTitle}
      </Heading>
      {step === "email" ? (
        <>
          <Text as="p" className="vp-lede vp-lede--tight">
            {t.signUpLede}
          </Text>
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
              {...fieldStatus(emailError)}
            />
          </div>
          <Button
            className="vp-main-action"
            label={t.continueButton}
            variant="primary"
            size="lg"
            type="submit"
          />
          <Text as="p" color="secondary" className="vp-help vp-switch">
            {t.haveAccountLead}{" "}
            <Link href={`/${lang}/sign-in`} label={t.haveAccountLink}>
              {t.haveAccountLink}
            </Link>
          </Text>
        </>
      ) : step === "password" ? (
        <>
          {who}
          {/* The address for password managers, which save it with the new password. */}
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
            // Always the same (as CodeBoxes'), or Astryx draws the input anew with the message and
            // the password is lost: a press after "Try again" would ask for it once more.
            statusVariant="detached"
            {...(error === undefined
              ? {}
              : { status: { type: "error", message: error, messageID: errorId } })}
          >
            <input
              id={passwordId}
              ref={password}
              className={`vp-input${shown ? " vp-input--shown" : ""}`}
              type={shown ? "text" : "password"}
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              minLength={MIN_PASSWORD_CHARS}
              maxLength={72}
              disabled={busy}
              aria-invalid={error === undefined ? undefined : true}
              aria-describedby={error === undefined ? hintId : errorId}
            />
          </Field>
          {error === undefined ? (
            <Text as="p" id={hintId} color="secondary" className="vp-hint">
              {t.newPasswordHint}
            </Text>
          ) : null}
          <CheckboxInput
            label={t.showPassword}
            value={shown}
            onChange={setShown}
            isDisabled={busy}
          />
          <Button
            className="vp-main-action"
            label={t.createAccountButton}
            variant="primary"
            size="lg"
            type="submit"
            isLoading={busy && !human.asked}
            isDisabled={human.asked}
          />
        </>
      ) : (
        <>
          {who}
          <Text as="p" id={sentId} color="secondary" className="vp-hint vp-hint--lead">
            {t.emailCodeSent}
          </Text>
          {resent ? <Banner className="vp-notice" status="info" title={t.resendDone} /> : null}
          <CodeBoxes
            label={t.codeLabel}
            describedBy={sentId}
            error={codeError}
            busy={busy}
            resetKey={resetKey}
            onChange={(next) => {
              code.current = next;
              if (next.length > 0 && codeError !== undefined) setCodeError(undefined);
            }}
            onComplete={() => {
              void confirm();
            }}
          />
          <Button
            className="vp-main-action"
            label={t.verifyEmailButton}
            variant="primary"
            size="lg"
            type="submit"
            isLoading={busy && !human.asked}
            isDisabled={human.asked}
          />
          <Button
            label={t.resendCode}
            variant="ghost"
            size="lg"
            className="vp-full"
            type="button"
            isDisabled={busy}
            onClick={() => {
              void resend();
            }}
          />
        </>
      )}
      {/* Kept across the steps, run for each email sent. */}
      <HumanCheck
        asked={human.asked}
        box={human.box}
        line={step === "code" ? t.askResend : t.askSignUp}
      />
      {step === "email" ? null : (
        <Text as="p" color="secondary" className="vp-help">
          {t.signUpHelp}{" "}
          <Link href={`mailto:${SUPPORT_EMAIL}`} label={SUPPORT_EMAIL}>
            {SUPPORT_EMAIL}
          </Link>
        </Text>
      )}
    </form>
  );
}
