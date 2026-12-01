import { Link } from "@astryxdesign/core/Link";
import { Eyebrow, HeyDovoTheme, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { PATHS } from "../../lib/paths";
import { DRAWINGS } from "../../lib/photos";
import { Drawing } from "./Drawing";

/**
 * The page's one dark chapter (research.md §5.1 row 6). It is a nested Hey Dovo Theme in dark mode,
 * so every token resolves to §4.0's dark set: ink ground, #222 panel, #B2B2B2 text, #3A90FE links.
 * No lime here. The wallet drawing is drawn in the muted #B2B2B2 line for this ground, and only from
 * 600 px (docs/design/website/images-v2.md §2).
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
            <Drawing drawing={DRAWINGS.wallet} className="money__drawing" />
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
