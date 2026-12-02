import type { Language } from "@heydovo/ui";
import type { ReactNode } from "react";

import type { ChannelDefinition, ChannelId } from "../../config/channels";
import { DOVO_PHONE } from "../../config/site";
import type { LandingCopy } from "../../content/types";
import { PATHS } from "../../lib/paths";
import { telHref } from "../../lib/start-links";
import { ChannelIcon } from "../ChannelIcon";

/** The placement tag the row's links carry to `/start` (messaging-gateway's "Entry links"). */
export const ROW_SRC = "hero-row";

/**
 * Where a channel in the row leads, from config only: Text and WhatsApp open `/start` in the page's
 * language, which builds the RCS, `sms:` and `wa.me` links for the device (`ch=wa` puts WhatsApp
 * first); Call is `tel:` with Dovo's number. Muse is not a link until it is built (step 22).
 */
export function channelHref(id: ChannelId, lang: Language): string | null {
  const start = `${PATHS[lang].start}?src=${ROW_SRC}`;
  switch (id) {
    case "text":
      return start;
    case "whatsapp":
      return `${start}&ch=wa`;
    case "call":
      return telHref();
    case "muse":
      return null;
  }
}

function accessibleName(id: ChannelId, names: LandingCopy["hero"]["channels"]["names"]): string {
  switch (id) {
    case "text":
      return names.text;
    case "whatsapp":
      return names.whatsapp;
    case "call":
      return `${names.call} ${DOVO_PHONE.display}`;
    case "muse":
      return "";
  }
}

/**
 * The ways to reach Dovo, under the hero's actions (docs/design/website/channels-v1.md §1, D-071):
 * icon then name, no border, fill or lime; one line from 768 px, two by two on phones. Every icon
 * sits in the same square box, a mark centred in it at its own proportion and smaller than ours, so
 * the names start on one line. Muse, not a link yet, has a quieter name. Only the
 * channels this build may show (src/config/launch.ts `channelsFor`); with fewer than two the row is
 * left out, since the lime button already says it.
 */
export function ChannelRow({
  copy,
  channels,
}: {
  copy: LandingCopy;
  channels: readonly ChannelDefinition[];
}): ReactNode {
  if (channels.length < 2) return null;
  const { listLabel, labels, names } = copy.hero.channels;
  return (
    <ul
      className={`channels channels--${String(channels.length)}`}
      aria-label={listLabel}
      data-count={channels.length}
    >
      {channels.map((channel) => {
        const href = channelHref(channel.id, copy.lang);
        const content = (
          <>
            {channel.icon.kind === "none" ? null : (
              <span className="channels__box">
                <ChannelIcon icon={channel.icon} className="channels__icon" />
              </span>
            )}
            <span className="channels__label">{labels[channel.id]}</span>
          </>
        );
        return (
          <li key={channel.id} className="channels__item" data-channel={channel.id}>
            {href === null ? (
              <span className="channels__link channels__link--plain">{content}</span>
            ) : (
              <a
                className="channels__link"
                href={href}
                aria-label={accessibleName(channel.id, names)}
              >
                {content}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
