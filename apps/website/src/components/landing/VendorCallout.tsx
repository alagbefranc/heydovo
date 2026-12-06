import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Eyebrow, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import { VENDOR_PORTAL } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { PATHS } from "../../lib/paths";
import { Placeholder } from "../Placeholder";
import { ArrowUpRight } from "./icons";

/**
 * For stores and trades (research.md §5.4): a white rounded panel with the 1 px hairline on the white page (D-155), the
 * heading and points in two columns on wide screens, and the dark pill to the vendor portal sign-up.
 */
export function VendorCallout({ copy }: { copy: LandingCopy }): ReactNode {
  const { vendors } = copy;
  return (
    <section id="vendors" className="vendors" aria-labelledby="vendors-title">
      <div className="container">
        <div className="vendors__panel">
          <div className="vendors__text">
            <div className="vendors__head">
              <Eyebrow>{vendors.eyebrow}</Eyebrow>
              <TwoToneHeading
                level={2}
                id="vendors-title"
                className="h2 vendors__title"
                lead={vendors.lead}
                echo={vendors.echo}
                echoTone="muted"
              />
            </div>
            <p className="lede vendors__intro">{vendors.intro}</p>
            <ul className="vendors__points">
              {vendors.points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
            <div className="vendors__actions">
              <span className="vendors__signup">
                <Button
                  label={vendors.signUp}
                  href={VENDOR_PORTAL.signUp.value}
                  variant="secondary"
                  size="lg"
                />
                {VENDOR_PORTAL.signUp.isPlaceholder ? (
                  <Placeholder kind="vendor-signup" label={copy.placeholder} />
                ) : null}
              </span>
              <Link href={PATHS[copy.lang].vendorTerms} className="text-link">
                {vendors.terms}
                <ArrowUpRight />
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
