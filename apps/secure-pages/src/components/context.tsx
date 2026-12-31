"use client";

import type { Locale } from "@heydovo/contracts";
import { createContext, useCallback, useContext, useState } from "react";

import type { Api, ApiResult, Output } from "../lib/api";
import type { FailureState } from "../lib/flow";
import { type RunOptions, runCall } from "../lib/run";
import type { Messages } from "../lib/i18n";

export type LinkView = Output<"resolveLink">;

export interface PageContext {
  api: Api;
  /** Solves one Turnstile challenge (for a second client, as the registration ticket's). */
  turnstile: () => Promise<string>;
  t: Messages;
  locale: Locale;
  view: LinkView;
  /** Replaces the page with a full-page state (expired, frozen…). */
  fail: (state: FailureState) => void;
  /** Asks for the texted code first, then runs `retry` (the gateway answered OTP_REQUIRED). */
  requireOtp: (retry: () => void) => void;
  /**
   * A dropped answer (network, Turnstile, the gateway busy): a "try again" screen over the page,
   * which stays mounted with its keys; "Try again" runs `retry`, the same call (docs/overnight D20).
   */
  pause: (state: FailureState, retry: () => void) => void;
  /**
   * Loads the link again as a new page (its own address, from the token in memory). The Vault
   * leaves Stripe's card form this way, so no PIN is ever typed in a document Stripe.js was loaded
   * in (docs/SECURITY.md, D-156).
   */
  reopen: () => void;
}

export const Ctx = createContext<PageContext | null>(null);

/**
 * Cloudflare waits for the person to tick its box (D-262): the page is waiting for them, not
 * working, so a busy button shows no spinner meanwhile and still starts nothing.
 */
export const Asked = createContext(false);

export function usePage(): PageContext {
  const ctx = useContext(Ctx);
  if (ctx === null) throw new Error("usePage outside a secure page");
  return ctx;
}

export { PIN_CALL, type RunOptions } from "../lib/run";

/**
 * Runs one API call for a step with the page's state (`busy`, the field's `error`), by the rules in
 * src/lib/run.ts (unit-tested there): OTP_REQUIRED asks for the code and runs the step again, a
 * dropped answer offers the same call again, a PIN call's dropped answer asks for the PIN again.
 */
export function useAction() {
  const { fail, requireOtp, pause } = usePage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const run = useCallback(
    <T,>(
      call: () => Promise<ApiResult<T>>,
      onOk: (data: T) => void,
      handled: readonly string[] = [],
      onHandled?: (code: string) => void,
      options: RunOptions = {},
    ): Promise<boolean> =>
      runCall(
        { setBusy, setError, fail, requireOtp, pause },
        call,
        onOk,
        handled,
        onHandled,
        options,
      ),
    [fail, requireOtp, pause],
  );

  return { busy, error, setError, run };
}
