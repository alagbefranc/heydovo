import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MESSAGES } from "../src/lib/i18n";
import { type ObjectName, cardPhoto, heroPhoto, objectSrc } from "../src/lib/photos";
import { GROUPS, type Group, type Niche, type StepId } from "../src/lib/setup";

const exists = (src: string) => existsSync(new URL(`../public${src}`, import.meta.url));
const NICHES: (Niche | undefined)[] = [undefined, "store", "food", "onsite", "appointments"];
const STEPS: StepId[] = ["business", "licence", "where", "catalogue", "payouts"];

describe("photos: every card and every wizard has its photo and words in both languages", () => {
  it("finds a file and an alt text (EN and FR) for every card of every niche", () => {
    for (const niche of NICHES) {
      for (const step of STEPS) {
        const photo = cardPhoto(niche, step);
        expect(exists(photo.src), photo.src).toBe(true);
        expect(MESSAGES.en[photo.alt], photo.alt).toBeTruthy();
        expect(MESSAGES.fr[photo.alt], photo.alt).toBeTruthy();
      }
    }
  });

  it("gives each niche its own card photos", () => {
    expect(cardPhoto("food", "catalogue").src).toBe("/setup/food/catalogue.webp");
    expect(cardPhoto("onsite", "payouts").src).toBe("/setup/onsite/paid.webp");
    expect(cardPhoto(undefined, "business").src).toBe("/setup/store/business.webp");
  });

  it("finds a portrait and its words for every answer, and before one", () => {
    for (const group of [...(Object.keys(GROUPS) as Group[]), undefined]) {
      const photo = heroPhoto(group);
      expect(exists(photo.src), photo.src).toBe(true);
      expect(MESSAGES.fr[photo.alt], photo.alt).toBeTruthy();
    }
    expect(heroPhoto("wellness").src).toBe("/setup/hero/health.webp");
  });

  it("finds the studio objects", () => {
    const names = [
      "calendar",
      "checklist",
      "clock",
      "storefront",
      "toolbox",
      "licence-card",
      // The Orders page's empty tabs (D-198).
      "service-bell",
      "receipt",
    ];
    for (const name of names as readonly ObjectName[]) {
      expect(exists(objectSrc(name)), name).toBe(true);
    }
  });
});
