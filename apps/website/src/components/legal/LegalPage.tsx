import { Eyebrow, type Language } from "@heydovo/ui";
import type { ReactNode } from "react";

import { en } from "../../content/en";
import { fr } from "../../content/fr";
import { LEGAL_CONTACT, type LegalDocument, type LegalText, isApproved } from "../../content/legal";
import { LEGAL_UI, type LegalUiCopy } from "../../content/pages";
import { type LegalSection, parseLegalMarkdown } from "../../lib/legal-markdown";
import { PageShell } from "../PageShell";
import { LegalBlock, LegalSectionView } from "./LegalBody";

/**
 * "DRAFT, not in effect" (D-066), on a page whose approved text has not arrived: it says the
 * approved text will appear here. Production never shows it, since the launch gate refuses a
 * production build while any legal page is not approved.
 */
function NotInEffectBanner({ ui }: { ui: LegalUiCopy }): ReactNode {
  return (
    <div className="legal__draft" role="note" aria-labelledby="legal-draft-title">
      <p id="legal-draft-title" className="legal__draft-title">
        {ui.banner.title}
      </p>
      <p>{ui.banner.body}</p>
    </div>
  );
}

/** Version, effective date and last update, from the document's one value each (research.md §5.3). */
function MetaRow({
  text,
  ui,
  approved,
}: {
  text: LegalText;
  ui: LegalUiCopy;
  approved: boolean;
}): ReactNode {
  return (
    <dl className="legal__meta">
      <div>
        <dt>{ui.version}</dt>
        <dd data-version={text.version}>{approved ? text.version : ui.underReview}</dd>
      </div>
      <div>
        <dt>{ui.effective}</dt>
        <dd>
          {approved && text.effectiveDate !== null ? (
            <time dateTime={text.effectiveDate}>{text.effectiveDate}</time>
          ) : (
            ui.notInEffect
          )}
        </dd>
      </div>
      {text.lastUpdated === null ? null : (
        <div>
          <dt>{ui.lastUpdated}</dt>
          <dd>
            <time dateTime={text.lastUpdated}>{text.lastUpdated}</time>
          </dd>
        </div>
      )}
    </dl>
  );
}

/**
 * Numbered contents (research.md §5.3): on phones a closed `<details>` above the text, on wide
 * screens a sticky column. Two elements because a `<details>` cannot be open at one width and
 * closed at another without script; the stylesheet shows one, so only one is ever in the
 * accessibility tree.
 */
function Contents({ sections, label }: { sections: LegalSection[]; label: string }): ReactNode {
  const list = (
    <ol className="legal__toc-list">
      {sections.map((section) => (
        <li key={section.id}>
          <a href={`#${section.id}`}>
            {section.number === null ? null : (
              <span className="legal__toc-num">{`${String(section.number)}.`}</span>
            )}
            {section.title}
          </a>
        </li>
      ))}
    </ol>
  );
  return (
    <>
      <nav className="legal__toc legal__toc--phone" aria-label={label}>
        <details className="legal__toc-details">
          <summary className="legal__toc-title">
            {label}
            <svg
              className="legal__toc-plus"
              width="16"
              height="16"
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M8 2.5v11M2.5 8h11" />
            </svg>
          </summary>
          {list}
        </details>
      </nav>
      <nav className="legal__toc legal__toc--wide" aria-label={label}>
        <p className="legal__toc-title" aria-hidden="true">
          {label}
        </p>
        {list}
      </nav>
    </>
  );
}

/** "Earlier versions" as a plain dated list (research.md §5.3), only when there are some. */
function EarlierVersions({ text, ui }: { text: LegalText; ui: LegalUiCopy }): ReactNode {
  const versions = text.earlierVersions ?? [];
  if (versions.length === 0) return null;
  return (
    <section className="legal__earlier" aria-labelledby="legal-earlier-title">
      <h2 id="legal-earlier-title" className="legal__h2">
        {ui.earlierVersions}
      </h2>
      <ul className="legal__earlier-list">
        {versions.map((v) => (
          <li key={v.version}>
            {ui.version} {v.version}, {ui.effective.toLowerCase()}{" "}
            <time dateTime={v.effectiveDate}>{v.effectiveDate}</time>
          </li>
        ))}
      </ul>
    </section>
  );
}

const COPY = { en, fr } as const;

/**
 * The legal page template (research.md §5.3): eyebrow and one-colour h1, the version row, then
 * either the approved text (numbered contents, sections as h2 with stable ids, earlier versions)
 * or, until it arrives, the not-in-effect banner; a contact line. No script.
 */
export function LegalPage({ doc, lang }: { doc: LegalDocument; lang: Language }): ReactNode {
  const text = doc.text[lang];
  const ui = LEGAL_UI[lang];
  const approved = isApproved(text);
  const tree = approved ? parseLegalMarkdown(text.body) : null;
  const contact = (
    <p className="legal__contact">
      {ui.questions} <a href={`mailto:${LEGAL_CONTACT}`}>{LEGAL_CONTACT}</a>
    </p>
  );
  return (
    <PageShell copy={COPY[lang]} twins={doc.paths} mainClassName="legal">
      <div className="container legal__inner">
        <header className="legal__head">
          <Eyebrow>{ui.eyebrow}</Eyebrow>
          <h1 id="legal-title" className="legal__title">
            {text.title}
          </h1>
          <MetaRow text={text} ui={ui} approved={approved} />
          {approved ? null : <NotInEffectBanner ui={ui} />}
        </header>
        {tree === null ? (
          <div className="legal__pending">{contact}</div>
        ) : (
          <div className="legal__layout">
            <Contents sections={tree.sections} label={ui.contents} />
            <article className="legal__body" aria-labelledby="legal-title">
              {tree.intro.map((block, i) => (
                <LegalBlock key={i} block={block} />
              ))}
              {tree.sections.map((section) => (
                <LegalSectionView key={section.id} section={section} />
              ))}
              <EarlierVersions text={text} ui={ui} />
              {contact}
            </article>
          </div>
        )}
      </div>
    </PageShell>
  );
}
