import { BrandHeader, LanguageToggle } from "@heydovo/ui";
import type { ReactNode } from "react";

import { startHref } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { HOME_HREFS, PATHS } from "../../lib/paths";
import { Closing } from "./Closing";
import { Footer } from "./Footer";
import { Hero } from "./Hero";
import { HowItWorks } from "./HowItWorks";
import { MoneyChapter } from "./MoneyChapter";
import { Questions } from "./Questions";
import { ServiceAreaNote } from "./ServiceAreaNote";
import { VendorCallout } from "./VendorCallout";
import { WhatYouCanAsk } from "./WhatYouCanAsk";

/** The landing page (research.md §5.1 as amended by critique.md and the approved mockup), in one language. */
export function LandingPage({ copy }: { copy: LandingCopy }): ReactNode {
  const { chrome } = copy;
  return (
    <>
      <BrandHeader
        homeHref={PATHS[copy.lang].home}
        homeSuffix={chrome.homeSuffix}
        links={[
          { href: "#how", label: chrome.nav.how },
          { href: "#ask", label: chrome.nav.ask },
          { href: "#vendors", label: chrome.nav.vendors },
          { href: "#questions", label: chrome.nav.questions },
        ]}
        linksLabel={chrome.navLabel}
        languageToggle={
          <LanguageToggle current={copy.lang} hrefs={HOME_HREFS} label={chrome.languageLabel} />
        }
        cta={{ href: startHref("nav"), label: chrome.cta }}
        skipLink={{ href: "#main", label: chrome.skip }}
      />
      <main id="main" tabIndex={-1}>
        <Hero copy={copy} />
        <HowItWorks copy={copy} />
        <WhatYouCanAsk copy={copy} />
        <MoneyChapter copy={copy} />
        <ServiceAreaNote copy={copy} />
        <VendorCallout copy={copy} />
        <Questions copy={copy} />
        <Closing copy={copy} />
      </main>
      <Footer copy={copy} year={new Date().getUTCFullYear()} onLanding />
    </>
  );
}
