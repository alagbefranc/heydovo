import { Button } from "@astryxdesign/core/Button";
import { BrandHeader, Eyebrow, type Language, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import { DOVO_PHONE } from "../../config/site";
import { en } from "../../content/en";
import { fr } from "../../content/fr";
import { START } from "../../content/pages";
import { PATHS } from "../../lib/paths";
import type { StartLinks } from "../../lib/start-links";
import { PhoneNumber } from "../Placeholder";
import { CopyNumber } from "./CopyNumber";
import { PhoneIcon } from "./icons";
import { QrCode } from "./QrCode";
import { type StartButton, StartButtons } from "./StartButtons";

const NUMBER_ID = "start-number";

/** "Or text or call", between two hairlines. */
function Divider({ label }: { label: string }): ReactNode {
  return (
    <div className="start__divider">
      <span className="start__rule" aria-hidden="true" />
      <p className="start__divider-label">{label}</p>
      <span className="start__rule" aria-hidden="true" />
    </div>
  );
}

/**
 * `/start` and `/fr/start` (research.md §5.2; the owner-approved mockup, artboard 3). The server
 * picks the layout from the device (src/lib/start-links.ts): on a phone, the lime "Open Messages"
 * (RCS or `sms:`) and the outline "Open WhatsApp", in the order `ch` asks for; on a computer, a QR
 * code to this page for the phone's camera and WhatsApp on the computer. Both show Dovo's number to
 * copy or call. No lime pill in the top bar: the page's own main button is the screen's one.
 */
export function StartPage({
  lang,
  links,
  qrUrl,
}: {
  lang: Language;
  links: StartLinks;
  /** The absolute address the desktop QR code opens (this page with the validated tags). */
  qrUrl: string;
}): ReactNode {
  const copy = START[lang];
  const landing = lang === "fr" ? fr : en;
  const other: Language = lang === "fr" ? "en" : "fr";
  const isDesktop = links.device === "desktop";
  const heading = isDesktop ? copy.desktop : copy.phone;

  const byId: Record<StartButton["id"], StartButton> = {
    messages: { id: "messages", label: copy.openMessages, href: links.messages.href },
    whatsapp: { id: "whatsapp", label: copy.openWhatsApp, href: links.whatsapp },
  };
  const buttons: readonly [StartButton, StartButton] = [byId[links.order[0]], byId[links.order[1]]];

  return (
    <>
      <BrandHeader
        homeHref={PATHS[lang].home}
        homeSuffix={landing.chrome.homeSuffix}
        links={[]}
        linksLabel={landing.chrome.navLabel}
        languageToggle={
          <a
            className="start__lang"
            href={`${PATHS[other].start}${links.query}`}
            lang={other}
            hrefLang={other === "fr" ? "fr-CA" : "en-CA"}
          >
            {copy.otherLanguage}
          </a>
        }
        skipLink={{ href: "#main", label: landing.chrome.skip }}
      />
      <main
        id="main"
        tabIndex={-1}
        className={`start start--${isDesktop ? "desktop" : "phone"}`}
        data-device={links.device}
      >
        <div className="start__inner">
          <Eyebrow align="center">{copy.eyebrow}</Eyebrow>
          <TwoToneHeading
            level={1}
            className="start__title"
            lead={heading.lead}
            echo={heading.echo}
          />
          <p className="start__intro">{heading.intro}</p>

          {isDesktop ? (
            <div className="qr">
              <QrCode url={qrUrl} label={copy.desktop.qrAlt} />
            </div>
          ) : (
            <StartButtons buttons={buttons} ready={copy.ready} retry={copy.retry} />
          )}

          <Divider label={copy.orTextOrCall} />
          <p className="start__number" id={NUMBER_ID}>
            <PhoneNumber placeholderLabel={landing.placeholder} />
          </p>
          <div className="start__number-actions">
            <CopyNumber
              value={DOVO_PHONE.e164}
              targetId={NUMBER_ID}
              label={copy.copy}
              name={copy.copyName}
              copied={copy.copied}
              fallback={copy.copyFallback}
            />
            {isDesktop ? null : (
              <Button
                label={copy.call}
                href={links.tel}
                variant="ghost"
                size="md"
                className="pill-outline start__small-button"
                icon={<PhoneIcon />}
              />
            )}
          </div>
          {isDesktop ? (
            <p className="start__desktop-whatsapp">
              <a href={links.whatsapp} data-start="whatsapp">
                {copy.desktop.whatsapp}
              </a>
            </p>
          ) : null}
        </div>
      </main>
      <footer className="start-footer">
        <p>{copy.smallPrint}</p>
        <p className="start-footer__links">
          <a href={PATHS[lang].terms}>{copy.terms}</a>
          <a href={PATHS[lang].privacy}>{copy.privacy}</a>
        </p>
      </footer>
    </>
  );
}
