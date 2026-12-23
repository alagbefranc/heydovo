import { LanguageToggle, Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { type Lang, MESSAGES } from "../lib/i18n";
import { PEOPLE } from "../lib/photos";
import { People } from "./PhotoSlot";

type AuthPage = "sign-in" | "sign-in/2fa" | "sign-up" | "sign-up/authenticator";

/** Two photos per page on a wide screen, the first alone on the phone (first step only). */
const PHOTOS = {
  "sign-in": [PEOPLE.trades, PEOPLE.salon],
  "sign-in/2fa": [PEOPLE.trades, PEOPLE.salon],
  "sign-up": [PEOPLE.selfie, PEOPLE.kitchen],
  "sign-up/authenticator": [PEOPLE.selfie, PEOPLE.kitchen],
} as const;

/**
 * The sign-in and sign-up screens' frame (D-207, the structure of Understory's sign-up): the one
 * question of the step on the left on white, laughing people on the right. On the phone one photo
 * sits above the first question and leaves once an email is given (`data-step` on the form,
 * portal.css), so every later field stays near the top, above the keyboard.
 */
export function AuthLayout({
  lang,
  page,
  children,
}: {
  lang: Lang;
  page: AuthPage;
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  // A step's twin in the other language works too: no cookie here is per language.
  const hrefs = { en: `/en/${page}`, fr: `/fr/${page}` } as const;
  const [first, second] = PHOTOS[page];
  const code = page === "sign-in/2fa" || page === "sign-up/authenticator";
  return (
    <div className={code ? "vp-auth vp-auth--code" : "vp-auth"}>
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
      <aside className="vp-auth__art">
        <People lang={lang} photo={first} className="vp-auth__one" lazy={code} />
        <svg className="vp-auth__loop" viewBox="0 0 150 130" aria-hidden="true">
          <path d="M30 0C40 40 74 62 98 50 122 38 112 6 88 12 60 20 62 70 92 126" />
        </svg>
        <People lang={lang} photo={second} className="vp-auth__two" lazy />
      </aside>
    </div>
  );
}
