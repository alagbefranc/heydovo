"use client";

import { Button } from "@astryxdesign/core/Button";
import { type ReactNode, type SyntheticEvent, type Ref, useEffect, useId, useRef } from "react";

import { digitsOnly } from "../lib/flow";

/**
 * The secure pages' building blocks. Buttons, text inputs and checkboxes are Astryx (themed by
 * packages/ui); the PIN and code fields are native inputs on purpose: Astryx's TextInput is
 * controlled, and React mirrors a controlled input's value into its `value` attribute, which
 * would put the PIN into the page's DOM (docs/overnight/step-14-decisions.md D6).
 */

/** One step of a page: its heading takes focus when the step changes, so a screen reader reads it. */
export function Screen({
  title,
  lede,
  children,
}: {
  title: string;
  lede?: string | undefined;
  children?: ReactNode;
}): ReactNode {
  const heading = useRef<HTMLHeadingElement>(null);
  // Unique: a step hidden under the code step or the "try again" screen keeps its own heading.
  const titleId = useId();
  useEffect(() => {
    heading.current?.focus({ preventScroll: false });
  }, [title]);
  return (
    <section className="sp-screen" aria-labelledby={titleId}>
      <h1 id={titleId} ref={heading} tabIndex={-1} className="sp-title">
        {title}
      </h1>
      {lede === undefined ? null : <p className="sp-lede">{lede}</p>}
      {children}
    </section>
  );
}

/** A full-page state (expired, used, frozen…), with at most one action. */
export function StateScreen({
  title,
  body,
  children,
}: {
  title: string;
  body: string;
  children?: ReactNode;
}): ReactNode {
  return (
    <Screen title={title} lede={body}>
      {children}
    </Screen>
  );
}

/** A step's form: Enter submits; nothing is posted by the browser (all calls are fetches). */
export function StepForm({
  onSubmit,
  children,
  label,
}: {
  onSubmit: () => void;
  children: ReactNode;
  label?: string;
}): ReactNode {
  return (
    <form
      className="sp-form"
      aria-label={label}
      noValidate
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

/** The one main action of a step (lime, D-065 "Open"). */
export function MainButton({
  label,
  busy = false,
  disabled = false,
  onClick,
  type = "submit",
}: {
  label: string;
  busy?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  type?: "submit" | "button";
}): ReactNode {
  return (
    <Button
      className="sp-main-action"
      label={label}
      variant="primary"
      size="lg"
      width="100%"
      type={type}
      isLoading={busy}
      isDisabled={disabled}
      {...(onClick === undefined ? {} : { onClick })}
    />
  );
}

/** A quieter choice beside the main action ("Not now", "I have neither"). */
export function QuietButton({
  label,
  onClick,
  disabled = false,
  destructive = false,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
}): ReactNode {
  return (
    <Button
      className="sp-quiet-action"
      label={label}
      variant={destructive ? "destructive" : "ghost"}
      size="lg"
      width="100%"
      type="button"
      isDisabled={disabled}
      onClick={onClick}
    />
  );
}

interface DigitFieldProps {
  id: string;
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  onChange: (digits: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  autoFocus?: boolean;
}

function DigitField({
  id,
  label,
  hint,
  error,
  onChange,
  inputRef,
  autoFocus = false,
  masked,
  max,
  autoComplete,
}: DigitFieldProps & { masked: boolean; max: number; autoComplete: string }): ReactNode {
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint === undefined ? null : hintId, error === undefined ? null : errorId]
    .filter((v) => v !== null)
    .join(" ");
  return (
    <div className="sp-field">
      <label htmlFor={id} className="sp-label">
        {label}
      </label>
      <input
        id={id}
        ref={inputRef}
        className={masked ? "sp-input sp-input--pin" : "sp-input sp-input--code"}
        type={masked ? "password" : "text"}
        inputMode="numeric"
        pattern="[0-9]*"
        maxLength={max}
        autoComplete={autoComplete}
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="done"
        // Password managers: never offer to save or fill a PIN.
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy === "" ? undefined : describedBy}
        autoFocus={autoFocus}
        onInput={(e) => {
          const el = e.currentTarget;
          const digits = digitsOnly(el.value, max);
          if (el.value !== digits) el.value = digits;
          onChange(digits);
        }}
      />
      {hint === undefined ? null : (
        <p id={hintId} className="sp-hint">
          {hint}
        </p>
      )}
      {error === undefined ? null : (
        <p id={errorId} className="sp-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The PIN: masked, numeric, 4 to 6 digits, never autofilled, never in the DOM as an attribute. */
export function PinField(props: DigitFieldProps): ReactNode {
  return <DigitField {...props} masked max={6} autoComplete="off" />;
}

/** A 6-digit code: the phone may fill a texted one (`one-time-code`). */
export function CodeField(props: DigitFieldProps & { fromEmail?: boolean }): ReactNode {
  const { fromEmail = false, ...rest } = props;
  return (
    <DigitField
      {...rest}
      masked={false}
      max={6}
      autoComplete={fromEmail ? "off" : "one-time-code"}
    />
  );
}

/** A short line of status for screen readers and sighted people alike. */
export function Notice({ children }: { children: ReactNode }): ReactNode {
  return (
    <p className="sp-notice" role="status">
      {children}
    </p>
  );
}
