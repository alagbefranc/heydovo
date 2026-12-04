"use client";

import type { Locale } from "@heydovo/contracts";
import { createContext, useCallback, useContext, useState } from "react";

import type { Api, ApiResult, Output } from "../lib/api";
import { type FailureState, failureState, inlineError, transient } from "../lib/flow";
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
}

export const Ctx = createContext<PageContext | null>(null);

export function usePage(): PageContext {
  const ctx = useContext(Ctx);
  if (ctx === null) throw new Error("usePage outside a secure page");
  return ctx;
}

/**
 * Runs one API call for a step: `busy` while it runs; an inline error (a wrong PIN or code) comes
 * back as `error` for the field; OTP_REQUIRED asks for the code and runs the step again; a dropped
 * answer offers to send the same call again (same body, same idempotency key); anything else
 * becomes a full-page state, unless the step handles that code itself (`handled`).
 */
export function useAction() {
  const { fail, requireOtp, pause } = usePage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const run = useCallback(
    async <T,>(
      call: () => Promise<ApiResult<T>>,
      onOk: (data: T) => void,
      handled: readonly string[] = [],
      onHandled?: (code: string) => void,
    ): Promise<boolean> => {
      setBusy(true);
      setError(undefined);
      const result = await call();
      setBusy(false);
      if (result.ok) {
        onOk(result.data);
        return true;
      }
      const { code } = result;
      if (handled.includes(code)) onHandled?.(code);
      else if (code === "OTP_REQUIRED") requireOtp(() => void run(call, onOk, handled, onHandled));
      else if (transient(code))
        pause(failureState(code), () => void run(call, onOk, handled, onHandled));
      else if (inlineError(code)) setError(code);
      else fail(failureState(code));
      return false;
    },
    [fail, requireOtp, pause],
  );

  return { busy, error, setError, run };
}
