import { Eyebrow, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import { startHref } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { MASCOT, type MascotImage } from "../../lib/photos";
import { Mascot } from "./Mascot";

/**
 * "Just ask Dovo" (D-155): two cards, groceries and trades, each a real request and what Dovo does
 * next (critique.md item 9), under the dove dressed for the job on a coloured well, ending with a
 * dark "Ask Dovo" pill to `/start` with the card's own placement tag. Lime stays on the top bar's
 * "Text Dovo" only (apps/website/CLAUDE.md).
 */
export function WhatYouCanAsk({ copy }: { copy: LandingCopy }): ReactNode {
  const { ask } = copy;
  return (
    <section id="ask" className="section section--flush-top ask" aria-labelledby="ask-title">
      <div className="container">
        <div className="ask__intro">
          <Eyebrow>{ask.eyebrow}</Eyebrow>
          <TwoToneHeading
            level={2}
            id="ask-title"
            className="h2 ask__title"
            lead={ask.lead}
            echo={ask.echo}
          />
        </div>
        <div className="ask__grid">
          <AskCard
            image={MASCOT.grocer}
            tone="apricot"
            title={ask.groceries.title}
            quote={ask.groceries.quote}
            body={ask.groceries.body}
            extra={ask.groceries.extra}
            askLabel={ask.askLabel}
            askSuffix={ask.groceries.askSuffix}
            href={startHref("ask-groceries", copy.lang)}
          />
          <AskCard
            image={MASCOT.trades}
            tone="lilac"
            title={ask.trades.title}
            quote={ask.trades.quote}
            body={ask.trades.body}
            askLabel={ask.askLabel}
            askSuffix={ask.trades.askSuffix}
            href={startHref("ask-trades", copy.lang)}
          />
        </div>
      </div>
    </section>
  );
}

function AskCard({
  image,
  tone,
  title,
  quote,
  body,
  extra,
  askLabel,
  askSuffix,
  href,
}: {
  image: MascotImage;
  tone: "apricot" | "lilac";
  title: string;
  quote: string;
  body: string;
  extra?: string;
  askLabel: string;
  askSuffix: string;
  href: string;
}): ReactNode {
  return (
    <article className="ask__card">
      <div className={`ask__well ask__well--${tone}`}>
        <Mascot image={image} className="ask__dove" />
      </div>
      <div className="ask__text">
        <h3 className="ask__label">{title}</h3>
        <blockquote className="ask__quote">{quote}</blockquote>
        <p className="ask__body">{body}</p>
        {extra === undefined ? null : <p className="ask__extra">{extra}</p>}
      </div>
      <a className="pill pill--ink ask__action" href={href}>
        {askLabel}
        <span className="visually-hidden">{askSuffix}</span>
      </a>
    </article>
  );
}
