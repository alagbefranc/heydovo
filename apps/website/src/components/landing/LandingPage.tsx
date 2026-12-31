import { BrandHeader, LanguageToggle } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { ChannelDefinition } from "../../config/channels";
import { buildEnvironment } from "../../config/environment";
import { channelsFor } from "../../config/launch";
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
import { Statement } from "./Statement";
import { VendorCallout } from "./VendorCallout";
import { WhatYouCanAsk } from "./WhatYouCanAsk";

/**
 * The landing page (research.md §5.1 as amended by critique.md and the approved mockup), in one
 * language. `channels` defaults to what this build's environment may show (D-071); tests pass
 * others.
 */
export function LandingPage({
  copy,
  intro,
  channels = channelsFor(buildEnvironment()),
}: {
  copy: LandingCopy;
  intro?: ReactNode;
  channels?: readonly ChannelDefinition[];
}): ReactNode {
  const { chrome } = copy;
  return (
    <>
      <BrandHeader
        homeHref={intro ? "#main" : PATHS[copy.lang].home}
        homeSuffix={chrome.homeSuffix}
        links={[
          { href: "#how", label: chrome.nav.how },
          { href: "#ask", label: chrome.nav.ask },
          ...(intro ? [{ href: "#money", label: copy.lang === "fr" ? "Tarifs" : "Pricing" }] : []),
          { href: "#vendors", label: chrome.nav.vendors },
          { href: "#questions", label: chrome.nav.questions },
        ]}
        linksLabel={chrome.navLabel}
        languageToggle={
          <LanguageToggle
            current={copy.lang}
            hrefs={intro ? { en: "/cinema", fr: "/fr/cinema" } : HOME_HREFS}
            label={chrome.languageLabel}
          />
        }
        cta={{ href: startHref("nav", copy.lang), label: chrome.cta }}
        skipLink={{ href: "#main", label: chrome.skip }}
      />
      <main id="main" tabIndex={-1}>
        {intro}
        <Hero copy={copy} channels={channels} />
        <Statement copy={copy} />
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
