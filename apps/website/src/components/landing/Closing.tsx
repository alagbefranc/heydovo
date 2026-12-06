import { Button } from "@astryxdesign/core/Button";
import type { ReactNode } from "react";

import { startHref } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { MASCOT } from "../../lib/photos";
import { PhoneNumber } from "../Placeholder";
import { Mascot } from "./Mascot";

/**
 * The closing band (D-155): a light grey panel (the brand's soft surface, for quiet bands) with the number itself in display type, left-aligned
 * (critique.md items 1 and 11), and Dovo the dove flying in with a paper grocery bag (at the band's right from 1024 px).
 */
export function Closing({ copy }: { copy: LandingCopy }): ReactNode {
  const { close } = copy;
  return (
    <section className="close" aria-labelledby="close-title">
      <div className="container">
        <div className="close__panel">
          <div className="close__inner">
            <h2 id="close-title" className="close__title">
              {close.title}
            </h2>
            <p className="close__number">
              <PhoneNumber placeholderLabel={copy.placeholder} />
            </p>
            <div className="close__actions">
              <Button
                label={copy.chrome.cta}
                href={startHref("close", copy.lang)}
                variant="secondary"
                size="lg"
              />
              <p className="close__note close__note--wide">{close.noteWide}</p>
              <p className="close__note close__note--phone">{close.notePhone}</p>
            </div>
          </div>
          <Mascot image={MASCOT.flying} className="close__dove" />
        </div>
      </div>
    </section>
  );
}
