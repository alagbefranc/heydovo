"use client";

import { Button } from "@astryxdesign/core/Button";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, use, useState } from "react";

import { PortalShell } from "../../../../components/PortalShell";
import { type StepUpAnswer, useStepUp } from "../../../../components/StepUpDialog";
import type { Lang } from "../../../../lib/i18n";

/**
 * Not a page of the portal: where the browser suites open "Confirm it's you" (D-249) until the page
 * that needs it is built. In no build but theirs (src/config/test-pages.ts).
 */
export default function StepUpTrial({ params }: { params: Promise<{ lang: string }> }): ReactNode {
  const lang = use(params).lang as Lang;
  const { ask, dialog } = useStepUp(lang);
  const [answers, setAnswers] = useState<StepUpAnswer[]>([]);
  return (
    <PortalShell lang={lang} account={undefined} menu={undefined}>
      <div className="vp-page">
        <Heading level={1}>Step-up</Heading>
        <Button
          className="vp-btn vp-btn--secondary"
          label="Ask for a fresh code"
          variant="secondary"
          size="lg"
          onClick={() => {
            void ask().then((answer) => {
              setAnswers((all) => [...all, answer]);
            });
          }}
        />
        <Text as="p" role="status">
          {answers.join(" ")}
        </Text>
      </div>
      {dialog}
    </PortalShell>
  );
}
