import { TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../../content/types";

/**
 * Where we serve, without naming a city: launch cities are not decided (D-065 "Open";
 * docs/design/website/README.md: no city is named as served before launch).
 */
export function ServiceAreaNote({ copy }: { copy: LandingCopy }): ReactNode {
  return (
    <section className="where" aria-labelledby="where-title">
      <div className="container where__inner">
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
