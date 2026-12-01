import { Button } from "@astryxdesign/core/Button";
import { BrandHeader, Eyebrow, LanguageToggle, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import { startHref } from "../config/site";
import type { LandingCopy } from "../content/types";
import { HOME_HREFS, PATHS } from "../lib/paths";
import { Footer } from "./landing/Footer";

/**
 * The 404 page, in the language of the path asked for: the same header, theme and footer as the
 * landing page, rendered on request under the nonce CSP like every page.
 */
export function NotFoundPage({ copy }: { copy: LandingCopy }): ReactNode {
  const { chrome, notFound } = copy;
  const home = PATHS[copy.lang].home;
  return (
    <>
      <BrandHeader
        homeHref={home}
        homeSuffix={chrome.homeSuffix}
        links={[]}
        linksLabel={chrome.navLabel}
        languageToggle={
          <LanguageToggle current={copy.lang} hrefs={HOME_HREFS} label={chrome.languageLabel} />
        }
        cta={{ href: startHref("nav"), label: chrome.cta }}
        skipLink={{ href: "#main", label: chrome.skip }}
      />
      <main id="main" tabIndex={-1} className="missing">
        <div className="container missing__inner">
          <Eyebrow>{notFound.eyebrow}</Eyebrow>
          <TwoToneHeading
            level={1}
            className="missing__title"
            lead={notFound.lead}
            echo={notFound.echo}
          />
          <p className="lede">{notFound.body}</p>
          <div className="missing__actions">
            <Button label={notFound.home} href={home} variant="secondary" size="lg" />
          </div>
        </div>
      </main>
      <Footer copy={copy} year={new Date().getUTCFullYear()} />
    </>
  );
}
