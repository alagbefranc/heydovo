"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import type { Lang } from "../lib/i18n";
import { type Problem, keepLang, openStripe, payoutsProblem } from "../lib/payouts";
import { renewSession } from "../lib/step-up";
import { useStepUp } from "./StepUpDialog";

/**
 * "Continue to Stripe" (D-255), for the bank page and Get started's step 4: `open` is the press, and
 * the page renders `dialog` (outside any form of its own) and says `problem`. A second tap while one
 * press is on its way is the same press. Once Stripe's page is loading the button stays busy: this
 * page is leaving.
 */
export function useStripe(lang: Lang): {
  open: () => void;
  isOpening: boolean;
  problem: Problem | undefined;
  dialog: ReactNode;
} {
  const { ask, dialog } = useStepUp(lang);
  const [isOpening, setIsOpening] = useState(false);
  const [problem, setProblem] = useState<Problem | undefined>(undefined);
  const pressed = useRef(false);

  const free = useCallback((): void => {
    pressed.current = false;
    setIsOpening(false);
  }, []);

  // Back from Stripe with the browser's own button, which may show this page as it was left.
  useEffect(() => {
    const shown = (event: PageTransitionEvent): void => {
      if (event.persisted) free();
    };
    window.addEventListener("pageshow", shown);
    return () => {
      window.removeEventListener("pageshow", shown);
    };
  }, [free]);

  const press = async (): Promise<void> => {
    if (pressed.current) return;
    pressed.current = true;
    setIsOpening(true);
    setProblem(undefined);
    const end = await openStripe({
      key: crypto.randomUUID(),
      post,
      // Nothing is on its way while the person types: the button is busy again once the code is in.
      ask: async () => {
        setIsOpening(false);
        const answer = await ask();
        setIsOpening(answer === "done");
        return answer;
      },
      renew: renewSession,
    });
    if (end.kind === "go") {
      keepLang(lang);
      window.location.assign(end.url);
      return;
    }
    if (end.kind === "ended") {
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    free();
    if (end.kind === "refused") setProblem(payoutsProblem(lang, end.code, end.requestId));
  };

  return {
    open: () => {
      void press();
    },
    isOpening,
    problem,
    dialog,
  };
}
