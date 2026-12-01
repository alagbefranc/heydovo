import { type Language, Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { type ConfigValue, LEGAL_NAME, MAILING_ADDRESS, VENDOR_PORTAL } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { HOME_HREFS, PATHS } from "../../lib/paths";
import { Placeholder } from "../Placeholder";

interface FooterLink {
  href: string;
  label: string;
  /** A shorter label for phones (the mockup's 390 px footer). */
  short?: string;
  /** Shown on wide screens only. */
  wideOnly?: boolean;
  /** The marker word when the link's address is still a placeholder. */
  placeholder?: string;
  lang?: string;
}

function FooterNav({
  label,
  links,
  className,
}: {
  label: string;
  links: FooterLink[];
  className?: string;
}): ReactNode {
  return (
    <nav
      className={className === undefined ? "footer__nav" : `footer__nav ${className}`}
      aria-label={label}
    >
      <p className="footer__label" aria-hidden="true">
        {label}
      </p>
      <ul className="footer__links">
        {links.map((link) => (
          <li
            key={link.href + link.label}
            className={link.wideOnly === true ? "footer__item--wide" : undefined}
          >
            <a className="footer__link" href={link.href} lang={link.lang}>
              {link.short === undefined ? (
                link.label
              ) : (
                <>
                  <span className="footer__text--wide">{link.label}</span>
                  <span className="footer__text--phone">{link.short}</span>
                </>
              )}
              {link.placeholder === undefined ? null : (
                <Placeholder kind="vendor-signup" label={link.placeholder} />
              )}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** A config value from src/config/site.ts, with the placeholder marker while it is one. */
function ConfigText({
  kind,
  item,
  label,
}: {
  kind: string;
  item: ConfigValue;
  label: string;
}): ReactNode {
  return item.isPlaceholder ? (
    <Placeholder kind={kind} label={label}>
      {item.value}
    </Placeholder>
  ) : (
    item.value
  );
}

/**
 * Flat footer, hairline above (research.md §5.1 row 11): links, legal entity, STOP line, photo note.
 * On the landing page its section links are in-page anchors; elsewhere they lead to the home
 * page's sections, and the other-language link goes to this page's twin.
 */
export function Footer({
  copy,
  year,
  onLanding = false,
  twins = HOME_HREFS,
}: {
  copy: LandingCopy;
  year: number;
  onLanding?: boolean;
  twins?: Readonly<Record<Language, string>>;
}): ReactNode {
  const { footer, chrome } = copy;
  const paths = PATHS[copy.lang];
  const other = copy.lang === "en" ? "fr" : "en";
  const section = (id: string): string => (onLanding ? `#${id}` : `${paths.home}#${id}`);
  return (
    <footer className="footer">
      <div className="container footer__inner">
        <div className="footer__top">
          <div className="footer__brand">
            <Wordmark />
            <p className="footer__about">{footer.about}</p>
          </div>
          <FooterNav
            label={footer.dovoLabel}
            links={[
              { href: section("how"), label: chrome.nav.how },
              { href: section("ask"), label: chrome.nav.ask, wideOnly: true },
              { href: section("questions"), label: chrome.nav.questions },
              { href: twins[other], label: footer.otherLanguage, lang: other },
            ]}
          />
          <FooterNav
            label={footer.vendorsLabel}
            links={[
              {
                href: VENDOR_PORTAL.signUp.value,
                label: footer.signUp,
                short: footer.signUpShort,
                ...(VENDOR_PORTAL.signUp.isPlaceholder ? { placeholder: copy.placeholder } : {}),
              },
              { href: VENDOR_PORTAL.signIn, label: footer.signIn },
              { href: paths.vendorTerms, label: footer.vendorTerms },
            ]}
          />
          <FooterNav
            label={footer.legalLabel}
            className="footer__nav--legal"
            links={[
              { href: paths.terms, label: footer.terms },
              { href: paths.privacy, label: footer.privacy },
              { href: paths.refunds, label: footer.refunds, short: footer.refundsShort },
              { href: paths.security, label: footer.security },
            ]}
          />
        </div>
        <div className="footer__bottom">
          <p>
            © {year} Hey Dovo ·{" "}
            <ConfigText kind="legal-name" item={LEGAL_NAME} label={copy.placeholder} /> ·{" "}
            <ConfigText kind="address" item={MAILING_ADDRESS} label={copy.placeholder} />
          </p>
          <p>{footer.stop}</p>
          <p>{footer.photos}</p>
        </div>
      </div>
    </footer>
  );
}
