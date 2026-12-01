import { TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";
import { DRAWINGS } from "../../lib/photos";
import { Drawing } from "./Drawing";

/**
 * Where we serve, without naming a city: launch cities are not decided (D-065 "Open";
 * docs/design/website/README.md: no city is named as served before launch). The grocery-bag drawing
 * sits left of the sentence.
 */
export function ServiceAreaNote({ copy }: { copy: LandingCopy }): ReactNode {
  return (
    <section className="where" aria-labelledby="where-title">
      <div className="container where__inner">
        <Drawing drawing={DRAWINGS.bag} className="where__drawing" />
        <TwoToneHeading
          level={2}
          id="where-title"
          className="where__title"
          lead={copy.where.title}
        />
      </div>
    </section>
  );
}
