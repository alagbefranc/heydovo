"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { FieldStatus } from "@astryxdesign/core/FieldStatus";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { Link } from "@astryxdesign/core/Link";
import frFR from "@astryxdesign/core/locales/fr-FR.generated.js";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Heading, Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import {
  type ReactNode,
  type Ref,
  type SyntheticEvent,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { Locale } from "@heydovo/contracts";

import { digitsOnly } from "../lib/flow";
import { MESSAGES, legalHref } from "../lib/i18n";
import { Asked } from "./context";

/**
 * The secure pages' building blocks, Astryx throughout (themed by packages/ui; D-192): buttons,
 * links, field errors (FieldStatus), notes (Banner), hidden words (VisuallyHidden) and the form's
 * spacing (FormLayout). The PIN and code inputs stay native on purpose: Astryx's TextInput is
 * controlled, and React mirrors a controlled input's value into its `value` attribute, which
 * would put the PIN into the page's DOM (docs/overnight/step-14-decisions.md D6).
 */

/**
 * Astryx's own words (the Stepper's "completed", a link's "opens in a new tab", a button's
 * "loading") in the page's language: French pages read Astryx's fr-FR catalogue, as the vendor
 * portal does.
 */
export function AstryxLocale({
  locale,
  children,
}: {
  locale: Locale;
  children: ReactNode;
}): ReactNode {
  return (
    <InternationalizationProvider
      locale={locale === "fr" ? "fr-CA" : "en-CA"}
      messages={{ "fr-CA": frFR }}
    >
      {children}
    </InternationalizationProvider>
  );
}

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

/**
 * The footer's legal links (pages on www.heydovo.com) in one language, each marked with it: Astryx
 * Links that open in a new tab and say so to a screen reader; never underlined (menu items, D-178).
 */
export function LegalLinks({ locale }: { locale: Locale }): ReactNode {
  const t = MESSAGES[locale];
  const lang = locale === "fr" ? "fr-CA" : "en-CA";
  const pages = [
    ["terms", t.legalTerms],
    ["privacy", t.legalPrivacy],
    ["refunds", t.legalRefunds],
  ] as const;
  // The language sits on a box that draws nothing (`display: contents`): Astryx's Link takes no
  // `lang`, and the links stay the footer's own flex items.
  return (
    <span className="sp-footer__links" lang={lang}>
      {pages.map(([page, label]) => (
        <Link
          key={page}
          href={legalHref(page, locale)}
          rel="noopener noreferrer"
          isExternalLink
          hasUnderline={false}
          color="secondary"
        >
          {label}
        </Link>
      ))}
    </span>
  );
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
  // As the step is drawn: a moment later it would take the focus from someone already in a field,
  // and what they type would go nowhere.
  useLayoutEffect(() => {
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
      <VisuallyHidden>{label}</VisuallyHidden>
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

/**
 * A step's form: Enter submits; nothing is posted by the browser (all calls are fetches). Astryx's
 * FormLayout spaces what it holds.
 */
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
      <FormLayout className="sp-form__fields">{children}</FormLayout>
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
  const asked = useContext(Asked);
  return (
    <Button
      className="sp-main-action"
      label={label}
      variant="primary"
      size="lg"
      type={type}
      isLoading={busy && !asked}
      isDisabled={disabled || (busy && asked)}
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
        <Text as="p" id={hintId} color="secondary" className="sp-hint">
          {hint}
        </Text>
      )}
      {/* Astryx announces it (assertive) each time it appears, as role="alert" did. */}
      {error === undefined ? null : (
        <FieldStatus id={errorId} type="error" message={error} variant="detached" />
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

/**
 * A short line of status for screen readers and sighted people alike: Astryx's info Banner (ink on
 * the soft grey in this theme, D-178), still a status.
 */
export function Notice({ children }: { children: ReactNode }): ReactNode {
  return <Banner status="info" title={children} role="status" />;
}

/**
 * A note with a title and a line, ink on the soft grey (Astryx's info Banner): the Vault's
 * view-only note (a status, said when it appears) or a booking's next step (a note on the page).
 */
export function Note({
  title,
  body,
  role = "status",
  className,
}: {
  title: string;
  body: string;
  role?: "status" | "note";
  className?: string;
}): ReactNode {
  return (
    <Banner
      status="info"
      title={title}
      description={body}
      role={role}
      {...(className === undefined ? {} : { className })}
    />
  );
}
