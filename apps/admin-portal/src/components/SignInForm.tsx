"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type ReactNode, type SyntheticEvent, useEffect, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { signInError } from "../lib/refusals";
import { TurnstileSilent } from "../lib/turnstile";
import { WORDS } from "../lib/words";
import { HumanCheck, useHumanCheck } from "./HumanCheck";

/** Enough of an address to be worth sending; the server decides the rest. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Step = "email" | "password" | "locked";

/**
 * Sign-in's first two questions, as the vendor portal's (D-176): the email, which sends nothing, so
 * the page cannot tell anyone whether an account exists; then the password, which makes the one
 * call, `/auth/sign-in`, with both and the human check's token (Supabase Auth judges it). The email
 * stays in this page's memory, never in the address. The password is a native input inside Astryx's
 * Field, because a controlled input's value is mirrored into the DOM's `value` attribute. One
 * message for a wrong email or a wrong password (docs/AUTH.md §3).
 *
 * `notice` and `isLocked` (too many wrong codes) come from what the Worker did last, never from the
 * address (src/app/sign-in/page.tsx).
 */
export function SignInForm({
  notice,
  isLocked,
}: {
  notice: string | undefined;
  isLocked: boolean;
}): ReactNode {
  const [step, setStep] = useState<Step>(isLocked ? "locked" : "email");
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [isBusy, setIsBusy] = useState(false);
  const [hasMoved, setHasMoved] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const human = useHumanCheck();
  const passwordId = useId();
  const errorId = useId();

  // Each new step puts the cursor in its one field (not on first load: the page opens calm).
  useEffect(() => {
    if (!hasMoved) return;
    if (step === "email") emailInput.current?.focus();
    if (step === "password") password.current?.focus();
  }, [step, hasMoved]);

  // A refused email or password: back into the field, after Astryx has drawn the message under it.
  useEffect(() => {
    if (emailError !== undefined) emailInput.current?.focus();
  }, [emailError]);
  useEffect(() => {
    if (error !== undefined) password.current?.focus();
  }, [error]);

  const go = (next: Step): void => {
    setHasMoved(true);
    setStep(next);
  };

  const toPassword = (): void => {
    const value = email.trim();
    const problem =
      value === "" ? WORDS.noEmail : EMAIL_SHAPE.test(value) ? undefined : WORDS.badEmail;
    setEmailError(problem);
    if (problem !== undefined) {
      emailInput.current?.focus();
      return;
    }
    setEmail(value);
    setError(undefined);
    go("password");
  };

  const signIn = async (): Promise<void> => {
    const pass = password.current?.value ?? "";
    if (pass === "") {
      setError(WORDS.noPassword);
      password.current?.focus();
      return;
    }
    setIsBusy(true);
    setError(undefined);
    let turnstileToken: string;
    try {
      turnstileToken = await human.token();
    } catch (failed) {
      setIsBusy(false);
      const words = signInError("CAPTCHA_FAILED");
      setError(failed instanceof TurnstileSilent ? `${words} ${WORDS.silent}` : words);
      return;
    }
    const answer = await post("/auth/sign-in", { email, password: pass, turnstileToken });
    if (answer?.ok === true) {
      const isNew = answer.body["next"] === "enrol";
      window.location.assign(isNew ? "/sign-in/authenticator" : "/sign-in/code");
      return;
    }
    setIsBusy(false);
    setError(signInError(answer?.code ?? "LOST"));
    if (password.current !== null) {
      password.current.value = "";
      password.current.focus();
    }
  };

  if (step === "locked") {
    return (
      <section className="ap-form" data-step={step} aria-labelledby="ap-title">
        <Heading level={1} id="ap-title" className="ap-title">
          {WORDS.lockedTitle}
        </Heading>
        <Text as="p" className="ap-lede">
          {WORDS.lockedBody}
        </Text>
        <Button
          className="ap-main-action"
          label={WORDS.startAgain}
          variant="primary"
          size="lg"
          onClick={() => {
            go("email");
          }}
        />
        <Help />
      </section>
    );
  }

  return (
    <form
      className="ap-form"
      data-step={step}
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        if (step === "email") toPassword();
        else void signIn();
      }}
    >
      <Heading level={1} id="ap-title" className="ap-title">
        {step === "email" ? WORDS.emailTitle : WORDS.passwordTitle}
      </Heading>
      {step === "email" ? (
        <>
          <Text as="p" className="ap-lede ap-lede--tight">
            {WORDS.emailLede}
          </Text>
          {notice === undefined || hasMoved ? null : (
            <Banner className="ap-notice" status="info" title={notice} />
          )}
          <div className="ap-field-lg">
            <TextInput
              ref={emailInput}
              label={WORDS.emailLabel}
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
            className="ap-main-action"
            label={WORDS.continue}
            variant="primary"
            size="lg"
            type="submit"
          />
        </>
      ) : (
        <>
          <div className="ap-who">
            <Text as="span" className="ap-who__email">
              {email}
            </Text>
            <Link
              label={WORDS.changeLabel}
              isDisabled={isBusy}
              onClick={() => {
                setError(undefined);
                go("email");
              }}
            >
              {WORDS.change}
            </Link>
          </div>
          {/* The address for password managers, which save it with the password. */}
          <input
            className="ap-hidden-user"
            type="email"
            name="username"
            autoComplete="username"
            value={email}
            readOnly
            tabIndex={-1}
          />
          <Field
            label={WORDS.passwordLabel}
            inputID={passwordId}
            isDisabled={isBusy}
            // Always the same, or Astryx draws the input anew with the message and the password is
            // lost: a press after "Try again" would ask for it once more.
            statusVariant="detached"
            {...(error === undefined
              ? {}
              : { status: { type: "error", message: error, messageID: errorId } })}
          >
            <input
              id={passwordId}
              ref={password}
              className="ap-input"
              type="password"
              autoComplete="current-password"
              disabled={isBusy}
              aria-invalid={error === undefined ? undefined : true}
              aria-describedby={error === undefined ? undefined : errorId}
            />
          </Field>
          <Button
            className="ap-main-action"
            label={WORDS.signIn}
            variant="primary"
            size="lg"
            type="submit"
            isLoading={isBusy && !human.asked}
            isDisabled={human.asked}
          />
        </>
      )}
      {/* Kept across both questions, run once, at the password. */}
      <HumanCheck asked={human.asked} box={human.box} line={WORDS.tick} />
      <Help />
    </form>
  );
}

const Help = (): ReactNode => (
  <Text as="p" color="secondary" className="ap-help">
    {WORDS.help}
  </Text>
);
