"use client";

import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useRef } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";
import { PAYOUTS_ENABLED, accessOf, bankHref, noAccessText } from "../lib/payouts";
import { groupPhoto } from "../lib/photos";
import { wizardProgress } from "../lib/steps";
import { SoonNote } from "./GetStarted";
import { useGroup } from "./useGroup";
import { usePayoutSetup } from "./usePayoutSetup";
import { useStripe } from "./useStripe";
import { Loading } from "./WhereWizard";
import { LoadFailed, WizardFrame } from "./WizardFrame";

/**
 * Get started, step 4 "Getting paid" (D-180, D-189; the design's wizard 4 and GlossGenius 9970 step
 * 14's "Set up payments"): what Stripe asks for, then its page (D-255, src/lib/payouts.ts), which
 * sends the owner back to the bank page. Once anything is begun there (D-256) the bank page has the
 * words and the ways on, so this step gives way to it. Anyone it does not open for is told why
 * instead of a button. While the flag is off the button shows, disabled, under "Payouts open soon".
 */
export function PayoutsWizard({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const { ready, failed, group, isOwner, status } = useGroup(lang);
  const { open, isOpening, problem, dialog } = useStripe(lang);
  const title = useRef<HTMLHeadingElement>(null);
  const access = accessOf({ status, isOwner });
  const bankAt = ready ? bankHref(lang, { status, isOwner }) : undefined;
  const { setup } = usePayoutSetup(lang, bankAt !== undefined);
  // `refused`: nobody can say where it stands, so the step stays what it was.
  const isBegun = setup !== undefined && setup.state !== "not_started" && setup.state !== "refused";
  useEffect(() => {
    if (isBegun && bankAt !== undefined) window.location.replace(bankAt);
  }, [isBegun, bankAt]);
  if (failed) return <LoadFailed lang={lang} />;
  if (!ready || isBegun || (bankAt !== undefined && setup === undefined))
    return <Loading lang={lang} label={t.payoutsOpening} />;
  const isShut = PAYOUTS_ENABLED && access !== "open";
  return (
    <>
      <WizardFrame
        lang={lang}
        title={t.payoutsTitle}
        titleRef={title}
        progress={wizardProgress(group, "payouts", 0)}
        photo={groupPhoto(group)}
        refusal={problem?.title}
        refusalDetail={problem?.detail}
        refusalRef={problem?.ref}
        back={{ href: `/${lang}` }}
        primary={
          isShut ? null : (
            <Button
              className="vp-btn"
              label={t.payoutsButton}
              variant="primary"
              size="lg"
              type="submit"
              isDisabled={!PAYOUTS_ENABLED}
              isLoading={isOpening}
            />
          )
        }
        onSubmit={PAYOUTS_ENABLED && !isShut ? open : () => undefined}
      >
        {PAYOUTS_ENABLED && access !== "open" ? (
          <SoonNote object={access === "owner" ? "keys" : "sign"} {...noAccessText(lang, access)} />
        ) : (
          <Text as="p" className="vp-wiz__lede">
            {t.payoutsBody} {t.payoutsNeed}
            {PAYOUTS_ENABLED ? ` ${t.payoutsStripeOnly}` : null}
          </Text>
        )}
        {PAYOUTS_ENABLED ? null : (
          <SoonNote object="jar" title={t.payoutsSoonTitle} body={t.payoutsSoonBody} />
        )}
      </WizardFrame>
      {dialog}
    </>
  );
}
