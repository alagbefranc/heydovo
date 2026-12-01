import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SecurityPolicyPage } from "../src/components/SecurityPolicyPage";
import { LandingPage } from "../src/components/landing/LandingPage";
import { CLAIMS, assertLaunchReady, launchBlockers } from "../src/config/launch";
import { placeholdersInUse } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";

/** The text of the pages that make product claims: the landing page and the security note. */
function pagesText(lang: "en" | "fr"): string {
  const landing = renderToStaticMarkup(<LandingPage copy={lang === "fr" ? fr : en} />);
  const security = renderToStaticMarkup(<SecurityPolicyPage lang={lang} />);
  return `${landing} ${security}`.replace(/<[^>]+>/g, " ");
}

const text = { en: pagesText("en"), fr: pagesText("fr") };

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

  it("keeps security@heydovo.com out of production until its forward is confirmed (D-067)", () => {
    const claim = CLAIMS.find((c) => c.id === "security-contact");
    expect(claim?.ready).toBe(false);
    expect(launchBlockers()).toContain("claim not yet true: security-contact (step 23)");
  });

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
