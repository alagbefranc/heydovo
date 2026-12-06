import { Link } from "@astryxdesign/core/Link";
import { Eyebrow, HeyDovoTheme, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { PATHS } from "../../lib/paths";

/**
 * The page's one dark chapter (research.md §5.1 row 6), as a bounded espresso panel on the cream
 * page (D-155). It is a nested Hey Dovo Theme in dark mode, so the tokens resolve to the dark set,
 * which landing.css warms to espresso and cream for this panel. No lime here.
 */
export function MoneyChapter({ copy }: { copy: LandingCopy }): ReactNode {
  const { money } = copy;
  return (
    <HeyDovoTheme mode="dark">
      <section id="money" className="money" aria-labelledby="money-title">
        <div className="container section money__grid">
          <div className="money__intro">
            <Eyebrow>{money.eyebrow}</Eyebrow>
            <TwoToneHeading
              level={2}
              id="money-title"
              className="h2"
              lead={money.lead}
              echo={money.echo}
            />
            <p className="lede">{money.intro}</p>
          </div>
          <div className="money__facts">
            <dl className="facts">
              {money.facts.map((fact) => (
                <div key={fact.term} className="facts__row">
                  <dt>{fact.term}</dt>
                  <dd>{fact.detail}</dd>
                </div>
              ))}
            </dl>
            <p className="money__footnote">
              {money.footnote}{" "}
              <Link href={PATHS[copy.lang].refunds} hasUnderline className="inline-link">
                {money.refundsLink}
              </Link>
            </p>
          </div>
        </div>
      </section>
    </HeyDovoTheme>
  );
}
