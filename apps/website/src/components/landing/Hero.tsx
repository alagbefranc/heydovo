import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { ChannelDefinition } from "../../config/channels";
import { startHref } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { MASCOT } from "../../lib/photos";
import { PhoneNumber } from "../Placeholder";
import { ChannelRow } from "./ChannelRow";
import { ArrowDown } from "./icons";
import { Mascot } from "./Mascot";
import { PhoneConversation } from "./PhoneConversation";

/**
 * The hero (D-155): the centred two-tone headline on the white page, the sentence with Dovo's
 * number, the actions and the row of ways to reach Dovo (channels-v1.md §1, D-071), then the stage:
 * the example order in an iPhone's Messages (PhoneConversation), Dovo the dove waving beside it,
 * and on wide screens the two notes about the price and the PIN pinned to the phone's side.
 */
export function Hero({
  copy,
  channels,
}: {
  copy: LandingCopy;
  /** The channels this build shows (src/config/launch.ts `channelsFor`). */
  channels: readonly ChannelDefinition[];
}): ReactNode {
  const { hero } = copy;
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero__inner">
        <div className="hero__copy">
          <TwoToneHeading
            level={1}
            id="hero-title"
            className="hero__title"
            lead={hero.lead}
            echo={hero.echo}
          />
          <p className="hero__support">
            {hero.supportLead}
            <PhoneNumber placeholderLabel={copy.placeholder} />
            {hero.supportTail}
          </p>
          <div className="hero__actions">
            <Button
              label={copy.chrome.cta}
              href={startHref("hero", copy.lang)}
              variant="secondary"
              size="lg"
            />
            <Link href="#how" className="text-link">
              {hero.howLink}
              <ArrowDown />
            </Link>
          </div>
          <ChannelRow copy={copy} channels={channels} />
          <p className="hero__ai">{hero.aiLine}</p>
        </div>

        <div className="hero__stage">
          <Mascot image={MASCOT.wave} className="hero__dove" firstScreen />
          <div className="hero__note hero__note--price">
            <p>{hero.notes[0]}</p>
            <svg width="58" height="34" viewBox="0 0 58 34" aria-hidden="true" focusable="false">
              <path d="M56 7C43 2 26 3 15 13c-4 4-7 9-9 15" />
              <path d="M12.5 22.5 5.7 28.6 3 19.8" />
            </svg>
          </div>
          <div className="hero__note hero__note--pin">
            <p>{hero.notes[1]}</p>
            <svg width="58" height="24" viewBox="0 0 58 24" aria-hidden="true" focusable="false">
              <path d="M56 16C44 20 26 20 6 10" />
              <path d="M13.4 6.9 5 9.4 8.6 17.3" />
            </svg>
          </div>
          <PhoneConversation copy={copy} />
        </div>
      </div>
    </section>
  );
}
