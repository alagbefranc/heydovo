import type { ReactNode } from "react";

import { MESSAGES, type MessageKey } from "../lib/i18n";

/**
 * A page with no link, so no known language: the same title and body in English, then French
 * (not-found, and the Stripe return pages /l/paid and /l/pay-cancelled).
 */
export function BothLanguages({ title, body }: { title: MessageKey; body: MessageKey }): ReactNode {
  return (
    <main id="main" className="sp-body">
      <section className="sp-screen">
        <h1 className="sp-title" lang="en-CA">
          {MESSAGES.en[title]}
        </h1>
        <p className="sp-lede" lang="en-CA">
          {MESSAGES.en[body]}
        </p>
        <h2 className="sp-title sp-title--second" lang="fr-CA">
          {MESSAGES.fr[title]}
        </h2>
        <p className="sp-lede" lang="fr-CA">
          {MESSAGES.fr[body]}
        </p>
      </section>
    </main>
  );
}
