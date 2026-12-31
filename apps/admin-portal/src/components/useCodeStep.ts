"use client";

import { useRef, useState } from "react";

import { post } from "../lib/client";
import { signInError } from "../lib/refusals";
import { WORDS } from "../lib/words";

/** These end the step. The Worker has said so for the sign-in page to tell (`COOKIES.said`). */
const OVER = new Set(["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "TOO_MANY_CODES"]);

export const toSignIn = (): void => {
  window.location.assign("/sign-in");
};

/** Whether a refusal ended the sign-in step it answered. */
export const isOver = (code: string): boolean => OVER.has(code);

/**
 * One 6-digit code: sent as soon as six digits are in, or with the button. Only a two-step answer
 * opens the portal; the Worker refuses anything else. `wrong` is what a wrong code says.
 */
export function useCodeStep(
  path: string,
  wrong: string,
): {
  boxes: {
    error: string | undefined;
    busy: boolean;
    resetKey: number;
    onChange: (code: string) => void;
    onComplete: () => void;
  };
  submit: () => void;
} {
  const [error, setError] = useState<string | undefined>(undefined);
  const [isBusy, setIsBusy] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const code = useRef("");
  const isSending = useRef(false);

  const send = async (): Promise<void> => {
    if (isSending.current) return;
    if (!/^\d{6}$/.test(code.current)) {
      setError(WORDS.badCode);
      return;
    }
    isSending.current = true;
    setIsBusy(true);
    setError(undefined);
    const answer = await post(path, { code: code.current });
    if (answer?.ok === true) {
      window.location.assign("/");
      return;
    }
    if (answer !== undefined && isOver(answer.code)) {
      toSignIn();
      return;
    }
    isSending.current = false;
    setIsBusy(false);
    // Undefined: "Use another account" dropped the call, and says itself how that went.
    if (answer !== undefined) {
      setError(answer.code === "CODE_INVALID" ? wrong : signInError(answer.code));
    }
    code.current = "";
    setResetKey((k) => k + 1);
  };
  const submit = (): void => {
    void send();
  };
  return {
    boxes: {
      ...{ error, busy: isBusy, resetKey, onComplete: submit },
      onChange: (next) => {
        code.current = next;
        if (next.length > 0) setError(undefined);
      },
    },
    submit,
  };
}
