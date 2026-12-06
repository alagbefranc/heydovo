"use client";

import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { type PaymentForm, mountPaymentElement, stripeAppearance } from "../lib/stripe";
import { usePage } from "./context";
import { ActionBar, MainButton, Notice, StepForm } from "./ui";

/**
 * Inlined at build time (docs/ENV.md: a public value, one per build; a live key only in a
 * production build, next.config.ts and src/config/stripe-key.ts).
 */
const PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "";

/**
 * A Hey Dovo token's resolved value for Stripe's Appearance API: colours are resolved by the
 * browser (the theme writes them as light-dark()), through a throwaway element's CSSOM style,
 * which the CSP allows (only style attributes in markup are refused); sizes are read as written.
 */
function readToken(name: string): string {
  const root = document.documentElement;
  if (!name.startsWith("--color-")) return getComputedStyle(root).getPropertyValue(name).trim();
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  probe.hidden = true;
  root.appendChild(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

/**
 * Stripe's Payment Element under the order's summary (D-152), flat, no card around it: card,
 * Apple Pay and Google Pay, Link off. Stripe.js is loaded here only, after the summary and the tap
 * to pay. The client secret goes to Stripe.js and nowhere else. "Pay $X" asks Stripe to authorise
 * the card (3D Secure in Stripe's frame); a decline shows Stripe's own message; once authorised,
 * the page waits for the webhook's confirmation (`onAuthorised`), never confirming anything itself.
 */
export function PayForm({
  clientSecret,
  payLabel,
  onAuthorised,
  onFailed,
  checking,
  children,
}: {
  clientSecret: string;
  payLabel: string;
  onAuthorised: () => void;
  /**
   * Stripe refused for another reason than a decline, or the form could not load: the flow asks the
   * wallet again (the link may have expired, the hold may be authorised already, or a new
   * PaymentIntent may replace this one).
   */
  onFailed: () => void;
  /** The flow is asking the wallet again: no new confirmation meanwhile. */
  checking: boolean;
  /** The order's summary, above the card form inside the same form (the bar stays in view). */
  children: ReactNode;
}): ReactNode {
  const { t, locale, pause } = usePage();
  const box = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const form = useRef<PaymentForm | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set at once, so a second submit in the same moment never confirms twice.
  const confirming = useRef(false);
  // The last refusal: Stripe's message (announced; shown here unless the form shows it already).
  const [error, setError] = useState<{ message: string; shownInForm: boolean } | undefined>(
    undefined,
  );
  // A failed load is tried again from the "try again" screen: a new attempt mounts a new form.
  const [attempt, setAttempt] = useState(0);
  // The latest language and callback, read when the form mounts or fails (no remount on change).
  const currentLocale = useRef(locale);
  const failedRef = useRef(onFailed);
  useEffect(() => {
    failedRef.current = onFailed;
  }, [onFailed]);
  const headingId = useId();

  useEffect(() => {
    const container = box.current;
    if (container === null) return;
    let live = true;
    let mounted: PaymentForm | undefined;
    const failed = () => {
      if (!live) return;
      pause("retry", () => {
        setAttempt((n) => n + 1);
        failedRef.current();
      });
    };
    setReady(false);
    mountPaymentElement({
      publishableKey: PUBLISHABLE_KEY,
      clientSecret,
      locale: currentLocale.current,
      appearance: stripeAppearance(readToken),
      container,
    }).then((f) => {
      if (!live) {
        f.destroy();
        return;
      }
      mounted = f;
      form.current = f;
      // A language switch while Stripe.js loaded.
      f.setLocale(currentLocale.current);
      f.onReady(() => {
        if (!live) return;
        setReady(true);
        section.current?.scrollIntoView({ block: "start" });
      });
      f.onLoadError(failed);
    }, failed);
    return () => {
      live = false;
      mounted?.destroy();
      form.current = null;
    };
  }, [clientSecret, attempt, pause]);

  // The language switch also switches Stripe's form.
  useEffect(() => {
    currentLocale.current = locale;
    form.current?.setLocale(locale);
  }, [locale]);

  const submit = () => {
    const f = form.current;
    if (f === null || confirming.current || checking || !ready) return;
    confirming.current = true;
    setBusy(true);
    setError(undefined);
    void f
      .confirm(window.location.origin)
      .catch(() => ({ kind: "failed" as const }))
      .then((outcome) => {
        confirming.current = false;
        setBusy(false);
        if (outcome.kind === "confirming") onAuthorised();
        else if (outcome.kind === "declined") setError(outcome);
        else if (outcome.kind === "failed") {
          setError({ message: t.payFailed, shownInForm: false });
          onFailed();
        }
      });
  };

  return (
    <StepForm onSubmit={submit}>
      {children}
      <section ref={section} className="sp-pay" aria-labelledby={headingId}>
        <h2 id={headingId} className="sp-pay__heading">
          {t.payCardHeading}
        </h2>
        <Text as="p" color="secondary" className="sp-pay__note">
          {t.payCardNote}
        </Text>
        {ready ? null : <Notice>{t.payCardLoading}</Notice>}
        <div
          ref={box}
          className={ready ? "sp-pay__element" : "sp-pay__element sp-pay__element--loading"}
        />
        {error === undefined ? null : (
          <p className={error.shownInForm ? "sp-visually-hidden" : "sp-error"} role="alert">
            {error.message}
          </p>
        )}
      </section>
      <ActionBar>
        <MainButton label={payLabel} busy={busy || checking} disabled={!ready} />
      </ActionBar>
    </StepForm>
  );
}
