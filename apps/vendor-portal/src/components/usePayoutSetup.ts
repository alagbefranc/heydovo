"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import type { Lang } from "../lib/i18n";
import { type PayoutSetup, askPayoutSetup } from "../lib/payouts";
import { renewSession } from "../lib/step-up";

/**
 * Where the bank set-up stands at Stripe (D-256), for the bank page and Get started's step 4: asked
 * once when the page opens (`isAsked`: for whom it opens) and once a press of "Check again", which
 * is `check`; a second press while one is on its way is the same press. Nothing asks by itself.
 * `setup` is undefined until the page has its first answer. A page the browser kept and shows again
 * (Back from Stripe) is opened anew: what it said may be over, and so may a check from before.
 */
export function usePayoutSetup(
  lang: Lang,
  isAsked: boolean,
): { setup: PayoutSetup | undefined; isChecking: boolean; check: () => void } {
  const [setup, setSetup] = useState<PayoutSetup | undefined>(undefined);
  const [isChecking, setIsChecking] = useState(false);
  const isAsking = useRef(false);
  /** The check whose answer counts. */
  const latest = useRef(0);

  const check = useCallback((): void => {
    if (isAsking.current) return;
    isAsking.current = true;
    setIsChecking(true);
    latest.current += 1;
    const mine = latest.current;
    void askPayoutSetup({ post, renew: renewSession }).then((answer) => {
      if (mine !== latest.current) return;
      isAsking.current = false;
      if (answer === "ended") {
        window.location.assign(`/${lang}/sign-in?r=ended`);
        return;
      }
      setIsChecking(false);
      setSetup(answer);
    });
  }, [lang]);

  useEffect(() => {
    if (!isAsked) return;
    check();
    const shown = (event: PageTransitionEvent): void => {
      if (!event.persisted) return;
      setSetup(undefined);
      isAsking.current = false;
      check();
    };
    window.addEventListener("pageshow", shown);
    return () => {
      window.removeEventListener("pageshow", shown);
    };
  }, [isAsked, check]);

  return { setup, isChecking, check };
}
