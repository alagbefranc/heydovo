import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import { describe, expect, it } from "vitest";

/**
 * Astryx installs its layer placement rules (menus, selects) as an inline <style>, which the CSP
 * (style-src 'self') blocks. The portal serves the same rules as a file under the id Astryx looks
 * for, so it finds them and adds nothing. It is kept as the repo's Prettier formats it
 * (`pnpm format:check` covers public/). This fails when an Astryx upgrade changes the rules.
 */
describe("the layer rules file matches Astryx's", () => {
  it("serves exactly the rules Astryx would install", async () => {
    const layer = dirname(createRequire(import.meta.url).resolve("@astryxdesign/core/Layer"));
    const rules = (await import(pathToFileURL(join(layer, "layerSlideRules.js")).href)) as {
      slideRulesCss: () => string;
      SLIDE_RULES_ID: string;
    };
    expect(rules.SLIDE_RULES_ID).toBe("astryx-layer-slide-rules");
    const file = new URL("../public/astryx-layer-slide-rules.css", import.meta.url);
    const options = { ...(await resolveConfig(file)), parser: "css" };
    expect(readFileSync(file, "utf8")).toBe(await format(rules.slideRulesCss(), options));
  });
});
