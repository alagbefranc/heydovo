"use client";

import { Field } from "@astryxdesign/core/Field";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useTypedEarly } from "../lib/typed-early";

const LENGTH = 6;
const BOXES = Array.from({ length: LENGTH }, (_, i) => i);

/**
 * A 6-digit code as six boxes (the owner's choice of 2026-12-08: Uber's sign-in pattern), for the
 * authenticator code at sign-in, the emailed code at sign-up and the first authenticator code.
 * Astryx has no code input, so the boxes are drawn over ONE native input inside Astryx's Field:
 * one label for screen readers, `one-time-code` autofill, paste, typing that moves on and
 * backspace that moves back all come from the input itself. `onComplete` fires as soon as six
 * digits are in. `resetKey` changing empties the boxes and puts the cursor back (a refused code).
 */
export function CodeBoxes({
  label,
  hint,
  error,
  busy,
  resetKey,
  autoFocus = true,
  describedBy: describedByProp,
  onChange,
  onComplete,
}: {
  label: string;
  /** Under the boxes; gives way to the error. */
  hint?: string;
  error: string | undefined;
  busy: boolean;
  resetKey: number;
  autoFocus?: boolean;
  /** The id of a line elsewhere on the page that says what this code is (no hint, no error). */
  describedBy?: string;
  onChange: (code: string) => void;
  onComplete: (code: string) => void;
}): ReactNode {
  const [digits, setDigits] = useState("");
  const [focused, setFocused] = useState(autoFocus);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  // A refused code: back into the boxes.
  useEffect(() => {
    if (error !== undefined) input.current?.focus();
  }, [error]);

  // The form sent with boxes still empty: back into them, every time (the message under them
  // may be the one already showing, which the effect above would not see).
  useEffect(() => {
    const el = input.current;
    const form = el?.form;
    if (el === null || form === null || form === undefined) return;
    const back = (): void => {
      if (el.value.length < LENGTH) el.focus();
    };
    form.addEventListener("submit", back);
    return () => {
      form.removeEventListener("submit", back);
    };
  }, []);

  useEffect(() => {
    if (resetKey === 0) return;
    setDigits("");
    if (input.current !== null) {
      input.current.value = "";
      input.current.focus();
    }
  }, [resetKey]);

  /** Keeps digits only, at most six; the caret always at the end, so the boxes fill in order. */
  const show = (raw: string): string => {
    const el = input.current;
    if (el === null) return "";
    const next = raw.replace(/\D/g, "").slice(0, LENGTH);
    if (el.value !== next) el.value = next;
    el.setSelectionRange(next.length, next.length);
    setDigits(next);
    onChange(next);
    return next;
  };

  const take = (raw: string): void => {
    const next = show(raw);
    if (next.length === LENGTH) onComplete(next);
  };

  // Shown and counted, never sent by itself: a browser that reloads the page may put back a code
  // that is no longer good, and each wrong one uses up a try. The button sends it.
  useTypedEarly(input, show);

  const active = Math.min(digits.length, LENGTH - 1);
  const describedBy = error !== undefined ? errorId : hint !== undefined ? hintId : describedByProp;
  return (
    <>
      <Field
        label={label}
        inputID={inputId}
        isDisabled={busy}
        // Always the same, or Astryx draws the input anew with the message and again without it,
        // and the first digit typed after a refused code is lost.
        statusVariant="detached"
        {...(error === undefined
          ? {}
          : { status: { type: "error", message: error, messageID: errorId } })}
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
            // Autofocus: the one thing to do on a code screen.
            autoFocus={autoFocus}
            // An Astryx Dialog gives this the focus itself, once it is open. `autoFocus` is false
            // there: it comes first, and the dialog would not know where the focus was before.
            data-autofocus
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
      {/* The hint gives way to an error, which already says what to do (no repeat). */}
      {error === undefined && hint !== undefined ? (
        <Text as="p" id={hintId} color="secondary" className="vp-hint">
          {hint}
        </Text>
      ) : null}
    </>
  );
}
