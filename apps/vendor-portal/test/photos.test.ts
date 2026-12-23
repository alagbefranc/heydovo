import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MESSAGES } from "../src/lib/i18n";
import {
  GROUP_OBJECT,
  type ObjectName,
  PEOPLE,
  type PeopleName,
  cardPhoto,
  groupPhoto,
  objectSrc,
} from "../src/lib/photos";
import { GROUPS, type Group, type Niche, type StepId } from "../src/lib/setup";

const exists = (src: string) => existsSync(new URL(`../public${src}`, import.meta.url));
const NICHES: (Niche | undefined)[] = [undefined, "store", "food", "onsite", "appointments"];
const STEPS: StepId[] = ["business", "licence", "where", "catalogue", "payouts"];
const ALL_GROUPS = Object.keys(GROUPS) as Group[];

describe("the people photos (D-207)", () => {
  it("finds both sizes, the label and the words in both languages for every photo", () => {
    for (const name of Object.keys(PEOPLE) as PeopleName[]) {
      const photo = PEOPLE[name];
      expect(exists(photo.src), photo.src).toBe(true);
      expect(exists(photo.small), photo.small).toBe(true);
      expect(exists(`/photos/people/swatch-${photo.tint}.webp`), photo.tint).toBe(true);
      for (const lang of ["en", "fr"] as const) {
        expect(MESSAGES[lang][photo.alt], photo.alt).toBeTruthy();
        expect(MESSAGES[lang][photo.label], photo.label).toBeTruthy();
      }
    }
  });

  it("gives each answer its own photo, the grocer before one and for something else", () => {
    expect(groupPhoto("wellness")).toBe(PEOPLE.wellness);
    expect(groupPhoto("vehicle")).toBe(PEOPLE.mechanic);
    expect(groupPhoto("restaurant")).toBe(PEOPLE.kitchen);
    expect(groupPhoto(undefined)).toBe(PEOPLE.grocer);
    expect(groupPhoto("other")).toBe(PEOPLE.grocer);
  });
});

describe("the object photos", () => {
  it("finds a tile's object for every answer, no two the same", () => {
    const names = ALL_GROUPS.map((g) => GROUP_OBJECT[g]);
    for (const name of names) expect(exists(objectSrc(name)), name).toBe(true);
    expect(new Set(names).size).toBe(ALL_GROUPS.length);
  });

  it("finds every object the screens name", () => {
    const names = [
      "calendar",
      "clock",
      "crate",
      "grocery-bag",
      "jar",
      "keys",
      "receipt",
      "service-bell",
      "sign",
      "takeout-bag",
    ];
    for (const name of names as readonly ObjectName[]) {
      expect(exists(objectSrc(name)), name).toBe(true);
    }
  });
});

describe("Get started's cards (until Home is rebuilt)", () => {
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
});
