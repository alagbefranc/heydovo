"use client";

import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useRef } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";
import { heroPhoto } from "../lib/photos";
import { wizardProgress } from "../lib/steps";
import { StudioObject } from "./PhotoSlot";
import { useGroup } from "./useGroup";
import { WizardFrame } from "./WizardFrame";

/**
 * Get started, step 4 "Getting paid" (D-180, D-189; the design's wizard 4 and GlossGenius 9970 step
 * 14's "Set up payments"): what the Stripe hand-off asks for, and that it opens soon. Not wired:
 * wallet-payments-service's `createConnectOnboardingLink` answers UNAVAILABLE until vendor-service
 * gives it the owner's contact email, it returns to a payouts page the portal does not have yet,
 * and it needs a 2FA within 10 minutes, which the portal cannot ask for again yet (docs/PENDING.md).
 * So "Continue to Stripe" shows, disabled, under the note.
 */
export function PayoutsWizard({ lang }: { lang: Lang }): ReactNode {
  const t = MESSAGES[lang];
  const { ready, group } = useGroup(lang);
  const title = useRef<HTMLHeadingElement>(null);
  if (!ready) return <div className="vp-wiz" />;
  return (
    <WizardFrame
      lang={lang}
      title={t.payoutsTitle}
      titleRef={title}
      progress={wizardProgress(group, "payouts", 0)}
      hero={heroPhoto(group)}
      back={{ href: `/${lang}` }}
      skip={false}
      primary={
        <Button className="vp-btn" label={t.payoutsButton} variant="primary" size="lg" isDisabled />
      }
      onSubmit={() => undefined}
    >
      <Text as="p" className="vp-wiz__lede">
        {t.payoutsBody} {t.payoutsNeed}
      </Text>
      <div className="vp-soon" role="note">
        <StudioObject name="payout-envelope" />
        <Text as="p" color="secondary" className="vp-soon__text">
          <Text as="span" weight="semibold" className="vp-soon__title">
            {t.payoutsSoonTitle}
          </Text>{" "}
          {t.payoutsSoonBody}
        </Text>
      </div>
    </WizardFrame>
  );
}
