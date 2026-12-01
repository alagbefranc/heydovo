import { Eyebrow, PhotoTile, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { PHOTOS } from "../../lib/photos";

/** "Ask, see the price, approve.": intro and the doorstep photo left, three numbered steps right. */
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
            {...PHOTOS.door}
            sizes="(min-width: 768px) 480px, calc(100vw - 32px)"
            alt={copy.alt.door}
            className="how__photo"
          />
        </div>
        <ol className="steps">
          {how.steps.map((step, index) => (
            <li key={step.title} className="steps__item">
              <span className="steps__number" aria-hidden="true">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div>
                <h3 className="steps__title">{step.title}</h3>
                <p className="steps__body">{step.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
