"use client";

import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, type SyntheticEvent, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { markWelcome } from "../lib/welcome";
import { type Lang, MESSAGES, SUPPORT_EMAIL, errorText } from "../lib/i18n";

/** Codes that end the attempt: the password step must be done again. */
const RESTART = new Set(["SESSION_INVALID", "TWO_FACTOR_REQUIRED"]);

/**
 * Step 2: the 6-digit code from the person's authenticator app (TOTP). A native input inside
 * Astryx's Field (`one-time-code`, numeric keypad), sent as soon as six digits are in (the
 * button stays for anyone who prefers it). Only an AAL2 answer opens the portal; the Worker
 * refuses anything else.
 */
export function CodeForm({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  const submit = async (): Promise<void> => {
    if (sending.current) return;
    const code = input.current?.value ?? "";
    if (!/^\d{6}$/.test(code)) {
      setError(t.errCodeFormat);
      input.current?.focus();
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    const answer = await post("/auth/verify", { code });
    if (answer.ok) {
      markWelcome(window.sessionStorage);
      window.location.assign(`/${lang}`);
      return;
    }
    if (RESTART.has(answer.code) || answer.code === "TOO_MANY_CODES") {
      window.location.assign(
        `/${lang}/sign-in?r=${answer.code === "TOO_MANY_CODES" ? "codes" : "ended"}`,
      );
      return;
    }
    sending.current = false;
    setBusy(false);
    setError(errorText(lang, answer.code));
    if (input.current !== null) {
      input.current.value = "";
      input.current.focus();
    }
  };

  const otherAccount = async (): Promise<void> => {
    await post("/auth/sign-out");
    window.location.assign(`/${lang}/sign-in`);
  };

  const describedBy = error === undefined ? hintId : `${hintId} ${errorId}`;
  return (
    <form
      className="vp-form"
      noValidate
      aria-labelledby="vp-title"
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="vp-form__head">
        <Text as="p" color="secondary" weight="medium" className="vp-kicker">
          {t.codeKicker}
        </Text>
        <Heading level={1} id="vp-title" className="vp-title">
          {t.codeTitle}
        </Heading>
        <Text as="p" color="secondary" className="vp-lede">
          {t.codeLede}
        </Text>
      </div>
      <Field
        label={t.codeLabel}
        inputID={inputId}
        description={t.codeHint}
        descriptionID={hintId}
        isDisabled={busy}
        {...(error === undefined
          ? {}
          : { status: { type: "error", message: error, messageID: errorId } })}
      >
        <input
          id={inputId}
          ref={input}
          className="vp-input vp-input--code"
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={6}
          autoComplete="one-time-code"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="done"
          // Autofocus: the one thing to do on this screen, reached from the password step.
          autoFocus
          disabled={busy}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={describedBy}
          onInput={(e) => {
            const el = e.currentTarget;
            const digits = el.value.replace(/\D/g, "").slice(0, 6);
            if (el.value !== digits) el.value = digits;
            if (digits.length === 6) void submit();
          }}
        />
      </Field>
      <Button
        className="vp-main-action"
        label={t.verifyButton}
        variant="primary"
        size="lg"
        type="submit"
        isLoading={busy}
      />
      <Button
        label={t.otherAccount}
        variant="ghost"
        size="lg"
        className="vp-full"
        type="button"
        isDisabled={busy}
        onClick={() => {
          void otherAccount();
        }}
      />
      <Text as="p" color="secondary" className="vp-help">
        {t.lostDevice}{" "}
        <Link href={`mailto:${SUPPORT_EMAIL}`} label={SUPPORT_EMAIL}>
          {SUPPORT_EMAIL}
        </Link>
      </Text>
    </form>
  );
}
