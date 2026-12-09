/**
 * 2D illustrations, not photographs or line art (the owner, 2026-12-08, D-180 amended): one per Get started card by
 * niche at `public/setup/<niche>/<card>.webp` (about 1200×800), one portrait per answer to "What
 * do you do?" at `public/setup/hero/<name>.webp` (900×1350), and flat objects for the large
 * empty and success surfaces at `public/setup/icons/<name>.webp` (512 px, decorative).
 */
import type { Messages } from "./i18n";
import type { Group, Niche, StepId } from "./setup";

/** Card files: the step's own name, "paid" for payouts. */
const CARD_FILE: Record<StepId, string> = {
  business: "business",
  licence: "licence",
  where: "where",
  catalogue: "catalogue",
  payouts: "paid",
};

/** Portraits by answer; Other and no answer yet use the grocer's. */
const HERO_FILE: Record<Group, string> = {
  grocer: "grocer",
  specialty: "specialty",
  restaurant: "food",
  home: "home",
  vehicle: "vehicle",
  beauty: "beauty",
  wellness: "health",
  other: "grocer",
};

export interface Photo {
  src: string;
  /** What the illustration shows, for screen readers (a message key). */
  alt: keyof Messages;
}

/** A Get started card's photo (16:10); the store's before the answer. */
export function cardPhoto(niche: Niche | undefined, step: StepId): Photo {
  const file = CARD_FILE[step];
  const kind = step === "licence" ? "appointments" : (niche ?? "store");
  return { src: `/setup/${kind}/${file}.webp`, alt: `alt_${kind}_${file}` as keyof Messages };
}

/** A wizard's portrait (right half, hidden on the phone). */
export function heroPhoto(group: Group | undefined): Photo {
  const file = HERO_FILE[group ?? "grocer"];
  return { src: `/setup/hero/${file}.webp`, alt: `alt_hero_${file}` as keyof Messages };
}

/** A flat object for a large empty, failure or success surface (decorative, alt=""). */
export type ObjectName =
  | "calendar"
  | "checklist"
  | "clock"
  | "grocery-bag"
  | "licence-card"
  | "payout-envelope"
  | "receipt"
  | "service-bell"
  | "storefront"
  | "takeout-bag"
  | "toolbox";

export const objectSrc = (name: ObjectName): string => `/setup/icons/${name}.webp`;
