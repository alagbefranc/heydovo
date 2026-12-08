import { Heading, Text } from "@astryxdesign/core/Text";
import { LanguageToggle, Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";
import { Sketch } from "./Sketch";

/**
 * The sign-in screens' frame: the wordmark and the language switch, the form on the left, and on
 * a wide screen a quiet panel that says what the portal is for (text and dashboard, one system).
 */
export function AuthLayout({
  lang,
  page,
  children,
}: {
  lang: Lang;
  page: "sign-in" | "sign-in/2fa";
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  // The code step's twin in the other language works too: the pending cookie is not per language.
  const hrefs = { en: `/en/${page}`, fr: `/fr/${page}` } as const;
  const art = page === "sign-in" ? "shopfront" : "key";
  return (
    <div className="vp-auth">
      <a className="vp-skip" href="#main">
        {t.skipToContent}
      </a>
      <header className="vp-auth__head">
        <a className="vp-home" href={`/${lang}`}>
          <Wordmark />
        </a>
        <LanguageToggle current={lang} hrefs={hrefs} label={t.languageLabel} />
      </header>
      <main className="vp-auth__main" id="main">
        <div className="vp-auth__form">
          <Sketch name={art} className="vp-auth__pic" />
          {children}
        </div>
        <aside className="vp-auth__aside" aria-labelledby="vp-aside-title">
          <Sketch name={art} className="vp-auth__art" />
          <Heading level={2} id="vp-aside-title" className="vp-auth__aside-title">
            {t.asideTitle}
          </Heading>
          <Text as="p" color="secondary" className="vp-auth__aside-body">
            {t.asideBody}
          </Text>
        </aside>
      </main>
    </div>
  );
}
