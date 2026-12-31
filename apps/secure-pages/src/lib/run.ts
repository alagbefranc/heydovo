import type { ApiResult } from "./api";
import { type FailureState, failureState, inlineError, transient } from "./flow";

/**
 * What a step does with each answer, outside React so CI runs it (test/run.test.ts); `useAction`
 * (src/components/context.tsx) gives it the page's state. An answer runs `onOk`; an inline error
 * (a wrong PIN or code) comes back for the field; OTP_REQUIRED asks for the code and runs the step
 * again; a dropped answer offers to send the same call again (same body, same idempotency key);
 * anything else becomes a full-page state, unless the step handles that code itself (`handled`).
 */

/**
 * `carriesPin`: the call sends a PIN. A dropped answer is then never sent again by itself (the PIN
 * would wait in a retry, and a replay could count a second wrong try or meet a link the first one
 * used): the step stays, its field empty, and asks for the PIN again (PIN_RESEND, or the reason
 * when the "are you a person?" check is what failed, D-262).
 */
export interface RunOptions {
  carriesPin?: boolean;
}

/** For a call that sends a PIN (RunOptions). */
export const PIN_CALL: RunOptions = { carriesPin: true };

/** The error that asks for the PIN again after a dropped answer: the check's own reasons, else PIN_RESEND. */
const PIN_AGAIN: Partial<Record<FailureState, string>> = {
  unchecked: "PIN_UNCHECKED",
  check_silent: "PIN_CHECK_SILENT",
};

/** Whether an error asks for the PIN again (its field is empty and takes the focus). */
export function asksPinAgain(code: string | undefined): boolean {
  return code === "PIN_RESEND" || Object.values(PIN_AGAIN).some((again) => again === code);
}

/** The page's state a step's call reports to (from `usePage` and `useAction`). */
export interface RunDeps {
  setBusy: (busy: boolean) => void;
  setError: (code: string | undefined) => void;
  fail: (state: FailureState) => void;
  requireOtp: (retry: () => void) => void;
  pause: (state: FailureState, retry: () => void) => void;
}

export async function runCall<T>(
  deps: RunDeps,
  call: () => Promise<ApiResult<T>>,
  onOk: (data: T) => void,
  handled: readonly string[] = [],
  onHandled?: (code: string) => void,
  options: RunOptions = {},
): Promise<boolean> {
  deps.setBusy(true);
  deps.setError(undefined);
  const result = await call();
  deps.setBusy(false);
  if (result.ok) {
    onOk(result.data);
    return true;
  }
  // Every run again keeps the call's options: after the texted code a PIN call is still one whose
  // lost answer asks for the PIN again (D-156 item 9), never "Try again" holding it.
  const again = () => void runCall(deps, call, onOk, handled, onHandled, options);
  const { code } = result;
  if (handled.includes(code)) onHandled?.(code);
  else if (code === "OTP_REQUIRED") deps.requireOtp(again);
  // A PIN call slowed by the rate limit: the wait is said, and "Try again" only asks for the PIN
  // again (nothing holds the PIN).
  else if (code === "RATE_LIMITED" && options.carriesPin === true)
    deps.pause(failureState(code), () => {
      deps.setError("PIN_RESEND");
    });
  else if (transient(code) && options.carriesPin === true)
    deps.setError(PIN_AGAIN[failureState(code)] ?? "PIN_RESEND");
  else if (transient(code)) deps.pause(failureState(code), again);
  else if (inlineError(code)) deps.setError(code);
  else deps.fail(failureState(code));
  return false;
}
