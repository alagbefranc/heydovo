import { Eyebrow, PhotoTile, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { DRAWINGS, PHOTOS } from "../../lib/photos";
import { Drawing } from "./Drawing";

/** One drawing per step, in order (docs/design/website/images-v2.md §2). */
const STEP_DRAWINGS = [DRAWINGS.ask, DRAWINGS.price, DRAWINGS.approve] as const;

/**
 * "Ask, see the price, approve.": intro and the delivery photo left, three numbered steps right,
 * each with its line drawing above the title.
 */
export function HowItWorks({ copy }: { copy: LandingCopy }): ReactNode {
  const { how } = copy;
  return (
    <section id="how" className="section how" aria-labelledby="how-title">
      <div className="container how__grid">
        <div className="how__intro">
          <Eyebrow>{how.eyebrow}</Eyebrow>
          <TwoToneHeading level={2} id="how-title" className="h2" lead={how.title} />
          <p className="lede">{how.intro}</p>
          <PhotoTile
            {...PHOTOS.hall}
            sizes="(min-width: 768px) 480px, calc(100vw - 32px)"
            alt={copy.alt.hall}
            className="how__photo"
          />
        </div>
        <ol className="steps">
          {how.steps.map((step, index) => {
            const drawing = STEP_DRAWINGS[index];
            return (
              <li key={step.title} className="steps__item">
                <span className="steps__number" aria-hidden="true">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <div>
                  {drawing === undefined ? null : (
                    <Drawing drawing={drawing} className="steps__drawing" />
                  )}
                  <h3 className="steps__title">{step.title}</h3>
                  <p className="steps__body">{step.body}</p>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
