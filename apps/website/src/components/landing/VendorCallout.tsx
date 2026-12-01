import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Eyebrow, PhotoTile, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import { VENDOR_PORTAL } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { PATHS } from "../../lib/paths";
import { PHOTOS } from "../../lib/photos";
import { Placeholder } from "../Placeholder";
import { ArrowUpRight } from "./icons";

/**
 * For stores and trades (research.md §5.4): tinted panel, black pill to the vendor portal sign-up.
 * The photograph is the counter still life, not a person, so nothing implies a real vendor said or
 * endorsed anything (critique.md item 8, visual-QA item 10).
 */
export function VendorCallout({ copy }: { copy: LandingCopy }): ReactNode {
  const { vendors } = copy;
  return (
    <section id="vendors" className="vendors" aria-labelledby="vendors-title">
      <div className="container">
        <div className="vendors__panel">
          <div className="vendors__text">
            <Eyebrow>{vendors.eyebrow}</Eyebrow>
            <TwoToneHeading
              level={2}
              id="vendors-title"
              className="h2 vendors__title"
              lead={vendors.lead}
              echo={vendors.echo}
              echoTone="muted"
            />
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
          <div className="vendors__media">
            <PhotoTile
              {...PHOTOS.counter}
              sizes="(min-width: 768px) 420px, calc(100vw - 72px)"
              alt={copy.alt.counter}
              className="vendors__photo"
            />
          </div>
        </div>
      </div>
    </section>
  );
}
