import { Button } from "@astryxdesign/core/Button";
import { Link } from "@astryxdesign/core/Link";
import { ConversationThread, PhotoTile, TwoToneHeading } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { ChannelDefinition } from "../../config/channels";
import { startHref } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { PHOTOS } from "../../lib/photos";
import { PhoneNumber } from "../Placeholder";
import { ChannelRow } from "./ChannelRow";
import { ArrowDown } from "./icons";

/**
 * Option A, "Pinned tiles", as amended by critique.md: centred two-tone h1 on the dot grid, the
 * static example order right under it, three photographs from three different scenes and
 * communities (docs/design/website/images-v2.md §1) pinned in the margins on wide screens (two below
 * the thread on phones), and two hand-drawn annotations. Under the actions, the row of ways to reach
 * Dovo (channels-v1.md §1, D-071), which replaced the eyebrow above the headline.
 */
export function Hero({
  copy,
  channels,
}: {
  copy: LandingCopy;
  /** The channels this build shows (src/config/launch.ts `channelsFor`). */
  channels: readonly ChannelDefinition[];
}): ReactNode {
  const { hero, thread, alt } = copy;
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

        <div className="hero__thread">
          <div className="hero__note hero__note--price">
            <p>{hero.notes[0]}</p>
            <svg width="58" height="34" viewBox="0 0 58 34" aria-hidden="true" focusable="false">
              <path d="M2 7c13-5 30-4 41 6 4 4 7 9 9 15" />
              <path d="M45.5 22.5 52.3 28.6 55 19.8" />
            </svg>
          </div>
          <div className="hero__note hero__note--pin">
            <p>{hero.notes[1]}</p>
            <svg width="58" height="24" viewBox="0 0 58 24" aria-hidden="true" focusable="false">
              <path d="M2 16c12 4 30 4 50-6" />
              <path d="M44.6 6.9 53 9.4 49.4 17.3" />
            </svg>
          </div>
          <ConversationThread
            locale={copy.htmlLang}
            name={thread.name}
            subtitle={thread.subtitle}
            badge={thread.badge}
            listLabel={thread.listLabel}
            senders={thread.senders}
            messages={thread.messages}
            caption={thread.caption}
          />
        </div>

        <div className="hero__tiles">
          <PhotoTile
            {...PHOTOS.kitchen}
            sizes="(min-width: 1181px) 264px, 192px"
            alt={alt.kitchen}
            priority
            className="hero__tile hero__tile--kitchen"
          />
          <PhotoTile
            {...PHOTOS.market}
            sizes="240px"
            alt={alt.market}
            className="hero__tile hero__tile--market"
          />
          <PhotoTile
            {...PHOTOS.sink}
            sizes="(min-width: 1181px) 248px, 154px"
            alt={alt.sink}
            priority
            className="hero__tile hero__tile--sink"
          />
        </div>
      </div>
    </section>
  );
}
