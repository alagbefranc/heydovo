import { readdirSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { BUILD_ENVIRONMENTS } from "../src/config/environment";
import { pageExtensions } from "../src/config/test-pages";

/** The pages only the browser suites open are in no build that anyone else can reach. */
describe("test pages", () => {
  it("are in a local build that asks for them, and in no other", () => {
    expect(pageExtensions("local", "true")).toEqual(["tsx", "ts", "jsx", "js", "e2e.tsx"]);
    for (const environment of [...BUILD_ENVIRONMENTS, undefined, ""]) {
      for (const flag of environment === "local" ? [undefined, "", "false", "1"] : ["true"]) {
        expect(pageExtensions(environment, flag)).toEqual(["tsx", "ts", "jsx", "js"]);
      }
    }
  });

  it("are all named so: nothing else lies in their folder", () => {
    const files = readdirSync(new URL("../src/app/[lang]/e2e", import.meta.url), {
      recursive: true,
      withFileTypes: true,
    }).filter((entry) => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const { name } of files) expect(name).toMatch(/^page\.e2e\.tsx$/);
  });
});
