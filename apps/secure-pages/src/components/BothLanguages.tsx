import { Heading, Text } from "@astryxdesign/core/Text";
import { Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { MESSAGES, type MessageKey } from "../lib/i18n";
import { LegalLinks, Sketch, type SketchName } from "./ui";

/**
 * A page with no link, so no known language (not-found, the Stripe return pages /l/paid and
 * /l/pay-cancelled, and /l/pay, the pay page after a reload): the app's shell (header with the wordmark, footer with the legal links) around
 * a full-page state drawn as StateScreen draws it (the sketch centred above the title and one
 * line), in English, then French, each block marked with its language. Static and server-rendered:
 * no language switch (both are shown) and nothing that needs the browser.
 */
export function BothLanguages({
  title,
  body,
  art,
}: {
  title: MessageKey;
  body: MessageKey;
  art: SketchName;
}): ReactNode {
  return (
    <div className="sp-shell">
      <header className="sp-header">
        <span className="sp-brand">
          <Wordmark />
        </span>
      </header>
      <main id="main" className="sp-body">
        <section className="sp-screen sp-screen--state" aria-labelledby="sp-state-title">
          <div className="sp-hero">
            <Sketch name={art} className="sp-art sp-art--state" />
            <div className="sp-hero__text" lang="en-CA">
              <Heading level={1} id="sp-state-title" className="sp-title">
                {MESSAGES.en[title]}
              </Heading>
              <Text as="p" color="secondary" className="sp-lede">
                {MESSAGES.en[body]}
              </Text>
            </div>
            <div className="sp-hero__text" lang="fr-CA">
              <Heading level={2} className="sp-title sp-title--second">
                {MESSAGES.fr[title]}
              </Heading>
              <Text as="p" color="secondary" className="sp-lede">
                {MESSAGES.fr[body]}
              </Text>
            </div>
          </div>
        </section>
      </main>
      <footer className="sp-footer">
        <div className="sp-footer__lang">
          <LegalLinks locale="en" />
        </div>
        <div className="sp-footer__lang">
          <LegalLinks locale="fr" />
        </div>
      </footer>
    </div>
  );
}
