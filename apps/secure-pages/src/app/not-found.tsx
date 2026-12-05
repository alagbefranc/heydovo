import type { ReactNode } from "react";

import { MESSAGES } from "../lib/i18n";

/** Any other path under /l: the same words as a malformed link, in both languages. */
export default function NotFound(): ReactNode {
  return (
    <main id="main" className="sp-body">
      <section className="sp-screen">
        <h1 className="sp-title">{MESSAGES.en.invalidTitle}</h1>
        <p className="sp-lede">{MESSAGES.en.invalidBody}</p>
        <h2 className="sp-title sp-title--second" lang="fr-CA">
          {MESSAGES.fr.invalidTitle}
        </h2>
        <p className="sp-lede" lang="fr-CA">
          {MESSAGES.fr.invalidBody}
        </p>
      </section>
    </main>
  );
}
