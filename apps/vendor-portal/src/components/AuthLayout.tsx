import { LanguageToggle, Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";

/**
 * The sign-in screens' frame (the owner's choice of 2026-12-08: Uber's sign-in pattern): a slim
 * ink bar with the wordmark and the language switch, then one narrow centred column on white
 * holding the one question of the step. Nothing else on the page.
 */
export function AuthLayout({
  lang,
  page,
  children,
}: {
  lang: Lang;
  page: "sign-in" | "sign-in/2fa" | "sign-up" | "sign-up/authenticator";
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  // A step's twin in the other language works too: no cookie here is per language.
  const hrefs = { en: `/en/${page}`, fr: `/fr/${page}` } as const;
  return (
    <div className="vp-auth">
      <a className="vp-skip" href="#main">
        {t.skipToContent}
      </a>
      <header className="vp-auth__bar">
        <a className="vp-home" href={`/${lang}`}>
          <Wordmark />
        </a>
        <LanguageToggle current={lang} hrefs={hrefs} label={t.languageLabel} />
      </header>
      <main className="vp-auth__main" id="main">
        <div className="vp-auth__col">{children}</div>
      </main>
    </div>
  );
}
