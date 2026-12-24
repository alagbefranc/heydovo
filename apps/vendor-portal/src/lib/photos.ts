/**
 * The portal's pictures (D-207, the owner's choice of 2026-12-23): photographs of laughing people
 * cut out over painted colour, with a handwritten label, and small photographed objects. All
 * generated: the people are not real, so no name, quote or claim ever stands beside them
 * (docs/DECISIONS.md). People at `public/photos/people/<name>.webp` (1000 px, and `-680` for
 * phones), objects at `public/photos/objects/<name>.webp` (360 px square, decorative).
 */
import type { Messages } from "./i18n";
import type { Group } from "./setup";

export interface Photo {
  src: string;
  /** What the picture shows, for screen readers (a message key). */
  alt: keyof Messages;
}

export interface PeoplePhoto extends Photo {
  /** The 680 px copy for phones. */
  small: string;
  height: number;
  /** The handwritten label's words, its painted colour and the corner it sits in. */
  label: keyof Messages;
  tint: "pink" | "sun" | "orange";
  side: "left" | "right";
}

/** Every people photo is this wide; its height differs. */
export const PEOPLE_WIDTH = 1000;

const people = (
  name: string,
  height: number,
  tint: PeoplePhoto["tint"],
  side: PeoplePhoto["side"],
): PeoplePhoto => ({
  src: `/photos/people/${name}.webp`,
  small: `/photos/people/${name}-680.webp`,
  height,
  tint,
  side,
  alt: `alt_people_${name}` as keyof Messages,
  label: `tag_${name}` as keyof Messages,
});

export const PEOPLE = {
  grocer: people("grocer", 633, "pink", "left"),
  specialty: people("specialty", 664, "sun", "right"),
  kitchen: people("kitchen", 605, "sun", "right"),
  trades: people("trades", 625, "orange", "left"),
  salon: people("salon", 651, "sun", "right"),
  wellness: people("wellness", 632, "pink", "left"),
  mechanic: people("mechanic", 653, "orange", "right"),
  selfie: people("selfie", 586, "pink", "left"),
} as const;
export type PeopleName = keyof typeof PEOPLE;

const GROUP_PEOPLE: Record<Group, PeopleName> = {
  grocer: "grocer",
  specialty: "specialty",
  restaurant: "kitchen",
  home: "trades",
  beauty: "salon",
  wellness: "wellness",
  vehicle: "mechanic",
  other: "grocer",
};

/** The people beside a setup step, by the answer to "What do you do?"; the grocer before one. */
export function groupPhoto(group: Group | undefined): PeoplePhoto {
  return PEOPLE[GROUP_PEOPLE[group ?? "grocer"]];
}

/** A small photographed object (decorative, alt=""). */
export type ObjectName =
  | "bowl"
  | "calendar"
  | "care"
  | "checklist"
  | "clock"
  | "crate"
  | "grocery-bag"
  | "jar"
  | "keys"
  | "receipt"
  | "salon"
  | "service-bell"
  | "sign"
  | "spice"
  | "takeout-bag"
  | "toolbox"
  | "tote"
  | "tyre";

export const objectSrc = (name: ObjectName): string => `/photos/objects/${name}.webp`;

/** The object on each "What do you do?" tile. */
export const GROUP_OBJECT: Record<Group, ObjectName> = {
  grocer: "crate",
  specialty: "spice",
  restaurant: "bowl",
  home: "toolbox",
  beauty: "salon",
  wellness: "care",
  vehicle: "tyre",
  other: "tote",
};
