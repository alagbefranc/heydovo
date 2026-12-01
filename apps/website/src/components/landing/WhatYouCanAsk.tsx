import { Eyebrow, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";

/** Two entries, groceries and trades, each a real request and what Dovo does next (critique.md item 9). */
export function WhatYouCanAsk({ copy }: { copy: LandingCopy }): ReactNode {
  const { ask } = copy;
  return (
    <section id="ask" className="section section--flush-top ask" aria-labelledby="ask-title">
      <div className="container">
        <Eyebrow>{ask.eyebrow}</Eyebrow>
        <TwoToneHeading
          level={2}
          id="ask-title"
          className="h2 ask__title"
          lead={ask.lead}
          echo={ask.echo}
        />
        <div className="ask__grid">
          <div className="ask__item">
            <h3 className="ask__label">{ask.groceries.title}</h3>
            <blockquote className="ask__quote">{ask.groceries.quote}</blockquote>
            <p className="ask__body">{ask.groceries.body}</p>
            <p className="ask__extra">{ask.groceries.extra}</p>
          </div>
          <div className="ask__item">
            <h3 className="ask__label">{ask.trades.title}</h3>
            <blockquote className="ask__quote">{ask.trades.quote}</blockquote>
            <p className="ask__body">{ask.trades.body}</p>
          </div>
        </div>
      </div>
    </section>
  );
}
