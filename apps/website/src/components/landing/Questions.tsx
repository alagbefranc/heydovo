import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { Plus } from "./icons";

/**
 * Six questions as native <details> rows (research.md §5.1 row 9): no script, CSP-safe, keyboard
 * and screen-reader support built in. Astryx's Collapsible needs client script for the same job.
 */
export function Questions({ copy }: { copy: LandingCopy }): ReactNode {
  const { faq } = copy;
  return (
    <section id="questions" className="section section--flush-top faq" aria-labelledby="faq-title">
      <div className="container faq__grid">
        <div className="faq__intro">
          <h2 id="faq-title" className="h2">
            {faq.title}
          </h2>
          <p className="faq__lede">{faq.intro}</p>
        </div>
        <div className="faq__list">
          {faq.items.map((item, index) => (
            <details key={item.question} className="faq__item" open={index === 0}>
              <summary className="faq__question">
                <span>{item.question}</span>
                <Plus />
              </summary>
              <p className="faq__answer">{item.answer}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
