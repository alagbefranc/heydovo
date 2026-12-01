import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { Eyebrow, PhotoTile, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import { VENDOR_PORTAL } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { PATHS } from "../../lib/paths";
import { DRAWINGS, PHOTOS } from "../../lib/photos";
import { Placeholder } from "../Placeholder";
import { Drawing } from "./Drawing";
import { ArrowUpRight } from "./icons";

/**
 * For stores and trades (research.md §5.4): tinted panel, black pill to the vendor portal sign-up.
 * The photograph is a bakery still life, not a person, so nothing implies a real vendor said or
 * endorsed anything (critique.md item 8, visual-QA item 10). The shop-front drawing sits beside the
 * eyebrow and heading.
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
              <Drawing drawing={DRAWINGS.shopfront} className="vendors__drawing" />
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
          <div className="vendors__media">
            <PhotoTile
              {...PHOTOS.bakery}
              sizes="(min-width: 768px) 420px, calc(100vw - 72px)"
              alt={copy.alt.bakery}
              className="vendors__photo"
            />
          </div>
        </div>
      </div>
    </section>
  );
}
