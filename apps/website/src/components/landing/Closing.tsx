import { Button } from "@astryxdesign/core/Button";
import type { ReactNode } from "react";

import { startHref } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { PhoneNumber } from "../Placeholder";

/** The closing band: the number itself in display type, left-aligned (critique.md items 1 and 11). */
export function Closing({ copy }: { copy: LandingCopy }): ReactNode {
  const { close } = copy;
  return (
    <section className="close" aria-labelledby="close-title">
      <div className="container close__inner">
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
    </section>
  );
}
