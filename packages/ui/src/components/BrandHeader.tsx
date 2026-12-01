import { Button } from "@astryxdesign/core/Button";
import type { ReactNode } from "react";

import { Wordmark } from "./Wordmark";

export interface HeaderLink {
  href: string;
  label: string;
}

export interface BrandHeaderProps {
  /** The home page in the current language. */
  homeHref: string;
  /** Visually hidden text after the wordmark, e.g. ", home" / ", accueil". */
  homeSuffix: string;
  /** In-page links shown in the bar on wide screens; on phones they move to the footer. May be empty. */
  links: readonly HeaderLink[];
  /** Accessible name of the links' `<nav>` ("Main" / "Principal"). */
  linksLabel: string;
  /** The language switch (LanguageToggle). */
  languageToggle: ReactNode;
  /**
   * The one lime action: "Text Dovo" (research.md §5: one lime pill per viewport, in the bar).
   * Omitted on a page whose own main button is the lime one (`/start`, research.md §5.2).
   */
  cta?: HeaderLink;
  /** "Skip to content" link target and text. */
  skipLink: HeaderLink;
}

/**
 * The sticky top bar: wordmark, in-page links (wide screens), language switch and the lime
 * "Text Dovo" pill (Astryx Button, `primary` = lime in the Hey Dovo theme).
 */
export function BrandHeader({
  homeHref,
  homeSuffix,
  links,
  linksLabel,
  languageToggle,
  cta,
  skipLink,
}: BrandHeaderProps): ReactNode {
  return (
    <>
      <a className="hd-skip" href={skipLink.href}>
        {skipLink.label}
      </a>
      <header className="hd-header">
        <div className="hd-header__bar">
          <a className="hd-header__home" href={homeHref}>
            <Wordmark />
            <span className="hd-vh">{homeSuffix}</span>
          </a>
          {links.length > 0 ? (
            <nav className="hd-header__links" aria-label={linksLabel}>
              {links.map((link) => (
                <a key={link.href} className="hd-header__link" href={link.href}>
                  {link.label}
                </a>
              ))}
            </nav>
          ) : (
            <span className="hd-header__links" aria-hidden="true" />
          )}
          <div className="hd-header__actions">
            {languageToggle}
            {cta === undefined ? null : (
              <Button label={cta.label} href={cta.href} variant="primary" size="md" />
            )}
          </div>
        </div>
      </header>
    </>
  );
}
