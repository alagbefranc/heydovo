import { Eyebrow, PhotoTile, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { DRAWINGS, PHOTOS } from "../../lib/photos";
import { Drawing } from "./Drawing";

/**
 * Two entries, groceries and trades, each a real request and what Dovo does next (critique.md item
 * 9). Each ends with its picture, under the text about the store or the trade rather than beside the
 * customer's words, so no generated person reads as the one quoted (D-065): a grocer at work for
 * groceries, a drawing for trades (the trades photograph is already in the hero).
 */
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
            <PhotoTile
              {...PHOTOS.dal}
              sizes="(min-width: 768px) 248px, 192px"
              alt={copy.alt.dal}
              className="ask__photo"
            />
          </div>
          <div className="ask__item">
            <h3 className="ask__label">{ask.trades.title}</h3>
            <blockquote className="ask__quote">{ask.trades.quote}</blockquote>
            <p className="ask__body">{ask.trades.body}</p>
            <Drawing drawing={DRAWINGS.trades} className="ask__drawing" />
          </div>
        </div>
      </div>
    </section>
  );
}
