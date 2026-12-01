import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LandingPage } from "../src/components/landing/LandingPage";
import { CLAIMS, assertLaunchReady, launchBlockers } from "../src/config/launch";
import { placeholdersInUse } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";

const text = {
  en: renderToStaticMarkup(<LandingPage copy={en} />).replace(/<[^>]+>/g, " "),
  fr: renderToStaticMarkup(<LandingPage copy={fr} />).replace(/<[^>]+>/g, " "),
};

describe("the claims register (src/config/launch.ts)", () => {
  it.each(CLAIMS.map((c) => [c.id, c] as const))(
    "%s is still on the page in both languages (remove it here when the copy drops it)",
    (_id, claim) => {
      expect(text.en).toMatch(claim.evidence.en);
      expect(text.fr).toMatch(claim.evidence.fr);
      expect(claim.steps.length).toBeGreaterThan(0);
      for (const step of claim.steps) expect(step).toBeGreaterThan(4);
    },
  );

  it("has unique ids", () => {
    expect(new Set(CLAIMS.map((c) => c.id)).size).toBe(CLAIMS.length);
  });
});

describe("the launch gate", () => {
  it("lists every placeholder and every claim not yet true", () => {
    const blockers = launchBlockers();
    for (const name of placeholdersInUse()) expect(blockers).toContain(`placeholder: ${name}`);
    for (const claim of CLAIMS.filter((c) => !c.ready)) {
      expect(blockers.some((b) => b.startsWith(`claim not yet true: ${claim.id} `))).toBe(true);
    }
  });

  it("refuses production while anything is left, and lets local and staging builds through", () => {
    expect(launchBlockers().length).toBeGreaterThan(0);
    expect(() => {
      assertLaunchReady("production");
    }).toThrow(/not ready for production/);
    expect(() => {
      assertLaunchReady("staging");
    }).not.toThrow();
    expect(() => {
      assertLaunchReady("local");
    }).not.toThrow();
  });

  it("fails closed: a build with ENVIRONMENT missing or misspelled never passes", () => {
    for (const environment of [undefined, "", "prod", "Production", "dev"]) {
      expect(() => {
        assertLaunchReady(environment);
      }).toThrow(/ENVIRONMENT must be one of local, staging, production/);
    }
  });

  it.runIf(process.env["ENVIRONMENT"] === "production")(
    "has no placeholder or unbuilt claim left (ENVIRONMENT=production)",
    () => {
      expect(launchBlockers()).toEqual([]);
    },
  );
});
