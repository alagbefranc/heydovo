"use client";

import { Button } from "@astryxdesign/core/Button";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Heading, Text } from "@astryxdesign/core/Text";
import {
  type ReactNode,
  type Ref,
  type SyntheticEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import type { Locale } from "@heydovo/contracts";

import { digitsOnly } from "../lib/flow";
import { MESSAGES, legalHref } from "../lib/i18n";

/**
 * The secure pages' building blocks. Buttons, text inputs and checkboxes are Astryx (themed by
 * packages/ui); the PIN and code fields are native inputs on purpose: Astryx's TextInput is
 * controlled, and React mirrors a controlled input's value into its `value` attribute, which
 * would put the PIN into the page's DOM (docs/overnight/step-14-decisions.md D6).
 */

/** The hand-drawn ink sketches (public/sketches, served under /l/): one per screen, decorative. */
export const SKETCHES = [
  "approve",
  "ask",
  "bag",
  "closed",
  "envelope",
  "hourglass",
  "key",
  "padlock",
  "shopfront",
  "unplugged",
  "wallet",
] as const;
export type SketchName = (typeof SKETCHES)[number];

/** A sketch: decorative (alt="", hidden from screen readers); multiply makes its paper disappear. */
export function Sketch({ name, className }: { name: SketchName; className: string }): ReactNode {
  return (
    <img
      className={className}
      src={`/l/sketches/${name}.webp`}
      alt=""
      aria-hidden="true"
      width={360}
      height={360}
      decoding="async"
      draggable={false}
    />
  );
}

/** The footer's legal links (pages on www.heydovo.com) in one language, each marked with it. */
export function LegalLinks({ locale }: { locale: Locale }): ReactNode {
  const t = MESSAGES[locale];
  const lang = locale === "fr" ? "fr-CA" : "en-CA";
  const pages = [
    ["terms", t.legalTerms],
    ["privacy", t.legalPrivacy],
    ["refunds", t.legalRefunds],
  ] as const;
  return pages.map(([page, label]) => (
    <a
      key={page}
      href={legalHref(page, locale)}
      lang={lang}
      rel="noopener noreferrer"
      target="_blank"
    >
      {label}
    </a>
  ));
}

/** Mounted in the browser: what must not be in the server's HTML (it would break the CSP) waits. */
function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return mounted;
}

/**
 * One step of a page: a muted kicker, the left-aligned display title, one sub line and the
 * screen's sketch to the right; `centred` for a full-page state (sketch above, title, one line).
 * The heading takes focus when the step changes, so a screen reader reads it.
 * BothLanguages draws the same centred markup for its static pages: change both together.
 */
export function Screen({
  title,
  lede,
  kicker,
  art,
  centred = false,
  children,
}: {
  title: string;
  lede?: string | undefined;
  kicker?: string | undefined;
  art?: SketchName | undefined;
  centred?: boolean;
  children?: ReactNode;
}): ReactNode {
  const heading = useRef<HTMLHeadingElement>(null);
  // Unique: a step hidden under the code step or the "try again" screen keeps its own heading.
  const titleId = useId();
  useEffect(() => {
    heading.current?.focus({ preventScroll: false });
  }, [title]);
  return (
    <section
      className={centred ? "sp-screen sp-screen--state" : "sp-screen"}
      aria-labelledby={titleId}
    >
      <div className={art === undefined || centred ? "sp-hero" : "sp-hero sp-hero--art"}>
        {centred && art !== undefined ? (
          <Sketch name={art} className="sp-art sp-art--state" />
        ) : null}
        <div className="sp-hero__text">
          {kicker === undefined ? null : (
            <Text as="p" color="secondary" weight="medium" className="sp-kicker">
              {kicker}
            </Text>
          )}
          <Heading level={1} id={titleId} ref={heading} tabIndex={-1} className="sp-title">
            {title}
          </Heading>
          {lede === undefined ? null : (
            <Text as="p" color="secondary" className="sp-lede">
              {lede}
            </Text>
          )}
        </div>
        {!centred && art !== undefined ? <Sketch name={art} className="sp-art" /> : null}
      </div>
      {children}
    </section>
  );
}

/** A full-page state (expired, used, frozen…): the sketch, a title, one line, at most two actions. */
export function StateScreen({
  title,
  body,
  art,
  children,
}: {
  title: string;
  body: string;
  art: SketchName;
  children?: ReactNode;
}): ReactNode {
  return (
    <Screen title={title} lede={body} art={art} centred>
      {children === undefined ? null : <ActionBar>{children}</ActionBar>}
    </Screen>
  );
}

/**
 * The bottom bar: one lime main action, an optional quiet one and a short status line. It sticks to the
 * bottom of the screen while the page scrolls, so the action is always in reach.
 */
export function ActionBar({ children }: { children: ReactNode }): ReactNode {
  return <div className="sp-bar">{children}</div>;
}

/**
 * Loading: the page's shape in grey (a heading, three rows, the action), and the words for screen
 * readers. Skeletons are drawn once in the browser: Astryx sizes them with a style attribute, which
 * the CSP refuses in the server's HTML; here their sizes come from classes.
 */
export function LoadingScreen({ label }: { label: string }): ReactNode {
  const mounted = useMounted();
  return (
    <div className="sp-loading" role="status">
      <span className="sp-visually-hidden">{label}</span>
      {mounted ? (
        <div className="sp-loading__shape" aria-hidden="true">
          <Skeleton className="sp-sk sp-sk--kicker" />
          <Skeleton className="sp-sk sp-sk--title" index={1} />
          <Skeleton className="sp-sk sp-sk--line" index={2} />
          {[0, 1, 2].map((i) => (
            <div key={i} className="sp-sk-row">
              <div className="sp-sk-col">
                <Skeleton className="sp-sk sp-sk--name" index={3 + i} />
                <Skeleton className="sp-sk sp-sk--note" index={3 + i} />
              </div>
              <Skeleton className="sp-sk sp-sk--amount" index={3 + i} />
            </div>
          ))}
          <div className="sp-bar">
            <Skeleton className="sp-sk sp-sk--button" radius="rounded" index={6} />
          </div>
        </div>
      ) : null}
    </div>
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
