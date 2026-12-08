"use client";

import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, type SyntheticEvent, useEffect, useId, useRef, useState } from "react";

import { post } from "../lib/client";
import { markWelcome } from "../lib/welcome";
import { type Lang, MESSAGES, SUPPORT_EMAIL, errorText } from "../lib/i18n";

/** Codes that end the attempt: the password step must be done again. */
const RESTART = new Set(["SESSION_INVALID", "TWO_FACTOR_REQUIRED"]);

const LENGTH = 6;
const BOXES = Array.from({ length: LENGTH }, (_, i) => i);

/**
 * Step (c): the 6-digit code from the person's authenticator app (TOTP), shown as six boxes (the
 * owner's choice of 2026-12-08: Uber's sign-in pattern). Astryx has no code input, so the boxes
 * are drawn over ONE native input inside Astryx's Field: one label for screen readers,
 * `one-time-code` autofill, paste, typing that moves on and backspace that moves back all come
 * from the input itself. Sent as soon as six digits are in (the button stays for anyone who
 * prefers it). Only an AAL2 answer opens the portal; the Worker refuses anything else.
 */
export function CodeForm({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [digits, setDigits] = useState("");
  const [focused, setFocused] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  // A refused code: back into the boxes once Astryx has drawn the message (the input is drawn anew
  // with its status, so a focus made before is lost).
  useEffect(() => {
    if (error !== undefined) input.current?.focus();
  }, [error]);

  const clear = (): void => {
    setDigits("");
    if (input.current !== null) {
      input.current.value = "";
      input.current.focus();
    }
  };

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
    clear();
  };

  /** Keeps digits only, at most six; the caret always at the end, so the boxes fill in order. */
  const take = (raw: string): void => {
    const el = input.current;
    if (el === null) return;
    const next = raw.replace(/\D/g, "").slice(0, LENGTH);
    if (el.value !== next) el.value = next;
    el.setSelectionRange(next.length, next.length);
    setDigits(next);
    if (next.length > 0 && error !== undefined) setError(undefined);
    if (next.length === LENGTH) void submit();
  };

  const otherAccount = async (): Promise<void> => {
    await post("/auth/sign-out");
    window.location.assign(`/${lang}/sign-in`);
  };

  const active = Math.min(digits.length, LENGTH - 1);
  const describedBy = error === undefined ? hintId : errorId;
  return (
    <form
      className="vp-form"
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Heading level={1} id="vp-title" className="vp-title">
        {t.codeTitle}
      </Heading>
      <Field
        label={t.codeLabel}
        inputID={inputId}
        isDisabled={busy}
        {...(error === undefined
          ? {}
          : {
              status: { type: "error", message: error, messageID: errorId },
              statusVariant: "detached",
            })}
      >
        <div className={`vp-otp${error === undefined ? "" : " is-error"}`}>
          <input
            id={inputId}
            ref={input}
            className="vp-otp__input"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={LENGTH}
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
            onFocus={() => {
              setFocused(true);
            }}
            onBlur={() => {
              setFocused(false);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              const end = el.value.length;
              if (el.selectionStart !== end || el.selectionEnd !== end) {
                el.setSelectionRange(end, end);
              }
            }}
            onPaste={(e) => {
              e.preventDefault();
              take(e.clipboardData.getData("text"));
            }}
            onInput={(e) => {
              take(e.currentTarget.value);
            }}
          />
          <div className="vp-otp__cells" aria-hidden="true">
            {BOXES.map((i) => (
              <span
                key={i}
                className={`vp-otp__cell${focused && !busy && i === active ? " is-active" : ""}`}
              >
                {digits[i] ?? ""}
              </span>
            ))}
          </div>
        </div>
      </Field>
      {/* The hint gives way to an error, which already says the code changes (no repeat). */}
      {error === undefined ? (
        <Text as="p" id={hintId} color="secondary" className="vp-hint">
          {t.codeHint}
        </Text>
      ) : null}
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
