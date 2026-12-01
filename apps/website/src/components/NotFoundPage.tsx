import { Button } from "@astryxdesign/core/Button";
import { Eyebrow, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { LandingCopy } from "../content/types";
import { HOME_HREFS, PATHS } from "../lib/paths";
import { PageShell } from "./PageShell";

/**
 * The 404 page, in the language of the path asked for: the same header, theme and footer as the
 * landing page, rendered on request under the nonce CSP like every page.
 */
export function NotFoundPage({ copy }: { copy: LandingCopy }): ReactNode {
  const { notFound } = copy;
  const home = PATHS[copy.lang].home;
  return (
    <PageShell copy={copy} twins={HOME_HREFS} mainClassName="missing">
      <div className="container missing__inner">
        <Eyebrow>{notFound.eyebrow}</Eyebrow>
        <TwoToneHeading
          level={1}
          className="missing__title"
          lead={notFound.lead}
          echo={notFound.echo}
        />
        <p className="lede">{notFound.body}</p>
        <div className="missing__actions">
          <Button label={notFound.home} href={home} variant="secondary" size="lg" />
        </div>
      </div>
    </PageShell>
  );
}
