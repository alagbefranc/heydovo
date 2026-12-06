import { Eyebrow, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { MASCOT } from "../../lib/photos";
import { Mascot } from "./Mascot";

/** Dovo the dove at each step, in order (D-155): texting, the receipt, flying off with a grocery bag. */
const STEP_POSES = [MASCOT.texting, MASCOT.receipt, MASCOT.flying] as const;

/**
 * "Ask, see the price, approve.": the heading and intro, then three numbered steps as white cards
 * on the cream page, each with the dove above its title.
 */
export function HowItWorks({ copy }: { copy: LandingCopy }): ReactNode {
  const { how } = copy;
  return (
    <section id="how" className="section how" aria-labelledby="how-title">
      <div className="container">
        <div className="how__intro">
          <Eyebrow>{how.eyebrow}</Eyebrow>
          <TwoToneHeading level={2} id="how-title" className="h2" lead={how.title} />
          <p className="lede">{how.intro}</p>
        </div>
        <ol className="steps">
          {how.steps.map((step, index) => {
            const pose = STEP_POSES[index];
            return (
              <li key={step.title} className="steps__item">
                <div className="steps__well">
                  {pose === undefined ? null : <Mascot image={pose} className="steps__dove" />}
                </div>
                <span className="steps__number" aria-hidden="true">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <h3 className="steps__title">{step.title}</h3>
                <p className="steps__body">{step.body}</p>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
