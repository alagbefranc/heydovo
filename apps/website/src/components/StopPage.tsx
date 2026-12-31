import { Button } from "@astryxdesign/core/Button";
import { Eyebrow, type Language } from "@heydovo/ui";
import type { ReactNode } from "react";

import { SUPPORT_EMAIL, VENDOR_PORTAL } from "../config/site";
import { en } from "../content/en";
import { fr } from "../content/fr";
import { STOP } from "../content/pages";
import { twinsOf } from "../lib/paths";
import { type Device, smsHref } from "../lib/start-links";
import { PageShell } from "./PageShell";
import { PhoneNumber } from "./Placeholder";

/** The one word that brings the texts back, in both languages (D-114). */
const WORD = "START";

/**
 * `/stop` and `/fr/stop` (D-111 item 3): what the reply to STOP links to. No sign-in and nothing
 * about the visitor. Its one button writes START to Dovo's number, on a phone only (the number itself
 * is there on every device); the top bar
 * leaves out "Text Dovo", whose "Hi Dovo" would not bring the texts back.
 */
export function StopPage({ lang, device }: { lang: Language; device: Device }): ReactNode {
  const copy = STOP[lang];
  const site = lang === "fr" ? fr : en;
  const [before, after] = copy.lead.split(WORD);
  const [beforeEmail, afterEmail] = copy.person.text.split(SUPPORT_EMAIL);
  return (
    <PageShell copy={site} twins={twinsOf("stop")} mainClassName="legal" textDovo={false}>
      <div className="container legal__inner legal__inner--narrow">
        <header className="legal__head">
          <Eyebrow>{copy.eyebrow}</Eyebrow>
          <h1 className="legal__title">{copy.title}</h1>
        </header>
        <article className="legal__body">
          <p className="lede">
            {before}
            <strong>{WORD}</strong>
            {after}
          </p>
          <div className="legal__action">
            {device === "desktop" ? null : (
              <>
                <Button
                  label={copy.button}
                  href={smsHref(device, WORD)}
                  variant="primary"
                  size="lg"
                />
                <p>{copy.buttonNote}</p>
              </>
            )}
            <p>
              {copy.number} <PhoneNumber placeholderLabel={site.placeholder} />
            </p>
          </div>
          {copy.sections.map((section) => (
            <section key={section.heading} className="legal__section">
              <h2 className="legal__h2">{section.heading}</h2>
              {section.paragraphs.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </section>
          ))}
          <section className="legal__section">
            <h2 className="legal__h2">{copy.person.heading}</h2>
            <p>
              {beforeEmail}
              <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
              {afterEmail}
            </p>
          </section>
          <section className="legal__section">
            <h2 className="legal__h2">{copy.store.heading}</h2>
            <p>{copy.store.text}</p>
            <p>
              <a href={VENDOR_PORTAL.signIn}>{copy.store.link}</a>
            </p>
          </section>
        </article>
      </div>
    </PageShell>
  );
}
