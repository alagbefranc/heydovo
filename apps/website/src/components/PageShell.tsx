import { BrandHeader, type Language, LanguageToggle } from "@heydovo/ui";
import type { ReactNode } from "react";

import { startHref } from "../config/site";
import type { LandingCopy } from "../content/types";
import { PATHS } from "../lib/paths";
import { Footer } from "./landing/Footer";

/**
 * The frame of every page that is not the landing page or `/start`: the top bar (wordmark,
 * language switch to this page's twin, the lime "Text Dovo"), the main region and the site footer.
 */
export function PageShell({
  copy,
  twins,
  mainClassName,
  children,
}: {
  copy: LandingCopy;
  /** This page in each language. */
  twins: Readonly<Record<Language, string>>;
  mainClassName: string;
  children: ReactNode;
}): ReactNode {
  const { chrome } = copy;
  return (
    <>
      <BrandHeader
        homeHref={PATHS[copy.lang].home}
        homeSuffix={chrome.homeSuffix}
        links={[]}
        linksLabel={chrome.navLabel}
        languageToggle={
          <LanguageToggle current={copy.lang} hrefs={twins} label={chrome.languageLabel} />
        }
        cta={{ href: startHref("nav", copy.lang), label: chrome.cta }}
        skipLink={{ href: "#main", label: chrome.skip }}
      />
      <main id="main" tabIndex={-1} className={mainClassName}>
        {children}
      </main>
      <Footer copy={copy} year={new Date().getUTCFullYear()} twins={twins} />
    </>
  );
}
