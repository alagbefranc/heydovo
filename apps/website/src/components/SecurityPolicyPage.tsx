import { Eyebrow, type Language } from "@heydovo/ui";
import type { ReactNode } from "react";

import { SECURITY_EMAIL } from "../config/site";
import { en } from "../content/en";
import { fr } from "../content/fr";
import { SECURITY } from "../content/pages";
import { twinsOf } from "../lib/paths";
import { PageShell } from "./PageShell";

/**
 * The short disclosure note that `security.txt`'s `Policy` points to (RFC 9116): where to write,
 * what to send, what to avoid while testing, and what we do. It promises only what is true today
 * (a person reads every report; no paid bug bounty).
 */
export function SecurityPolicyPage({ lang }: { lang: Language }): ReactNode {
  const copy = SECURITY[lang];
  const [before, after] = copy.lead.split(SECURITY_EMAIL);
  return (
    <PageShell copy={lang === "fr" ? fr : en} twins={twinsOf("security")} mainClassName="legal">
      <div className="container legal__inner legal__inner--narrow">
        <header className="legal__head">
          <Eyebrow>{copy.eyebrow}</Eyebrow>
          <h1 className="legal__title">{copy.title}</h1>
        </header>
        <article className="legal__body">
          <p className="lede">
            {before}
            <a href={`mailto:${SECURITY_EMAIL}`}>{SECURITY_EMAIL}</a>
            {after}
          </p>
          {copy.sections.map((section) => (
            <section key={section.heading} className="legal__section">
              <h2 className="legal__h2">{section.heading}</h2>
              {section.paragraphs.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </section>
          ))}
          <p className="legal__contact">
            <a href="/.well-known/security.txt">{copy.machineReadable}</a>
          </p>
        </article>
      </div>
    </PageShell>
  );
}
