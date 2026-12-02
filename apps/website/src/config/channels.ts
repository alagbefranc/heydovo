import { ICONS, type Icon, MARKS } from "../lib/photos";

/**
 * The ways to reach Dovo, in the order the hero row and `/start` show them (D-071;
 * docs/design/website/channels-v1.md §1): Text (SMS and RCS, one item: both are a text to the
 * number in the phone's own messages app), WhatsApp, Muse (Meta's assistant, through Hey Dovo's
 * MCP connector) and Call.
 *
 * Each names the launch claim (src/config/launch.ts) that makes it true: production renders a
 * channel only once that claim is `ready` (`channelsFor`); staging and local render every one.
 * The icon is our own hand-drawn one, or a third-party mark shown exactly as supplied
 * (docs/design/website/brand/README.md), whose permission is its own launch claim; `none` shows the
 * name alone (the fallback for a mark the owner may not use).
 */
export const CHANNEL_IDS = ["text", "whatsapp", "muse", "call"] as const;
export type ChannelId = (typeof CHANNEL_IDS)[number];

export type Mark = keyof typeof MARKS;

export type ChannelIcon =
  { kind: "drawn"; file: Icon } | { kind: "mark"; mark: Mark; file: Icon } | { kind: "none" };

export interface ChannelDefinition {
  id: ChannelId;
  /** The id of the launch claim that must be ready before production shows this channel. */
  claim: string;
  icon: ChannelIcon;
}

export const CHANNELS: readonly ChannelDefinition[] = [
  { id: "text", claim: "order-by-text", icon: { kind: "drawn", file: ICONS.text } },
  {
    id: "whatsapp",
    claim: "whatsapp",
    icon: { kind: "mark", mark: "whatsapp", file: MARKS.whatsapp },
  },
  { id: "muse", claim: "meta-muse", icon: { kind: "mark", mark: "muse", file: MARKS.muse } },
  { id: "call", claim: "phone-calls", icon: { kind: "drawn", file: ICONS.call } },
];
