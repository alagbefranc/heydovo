import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import main from "../playwright.config";
import vaultOff from "../playwright.vault-off.config";

/**
 * CI runs the browser suites in a job for each browser (.github/workflows/ci.yml, `e2e-secure-pages`),
 * by the first word of a project's name. Playwright only complains when a filter matches nothing, so
 * a project no job names would stop running with every job still green.
 */
const workflow = readFileSync(
  new URL("../../../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const start = workflow.indexOf("\n  e2e-secure-pages:\n");
const job = workflow.slice(start, workflow.indexOf("\n  e2e-secure-pages-real:\n"));
const browsers = (/^ {8}browser: \[([a-z, ]+)\]$/m.exec(job)?.[1] ?? "").split(", ");

describe("CI's browser jobs", () => {
  it.each([
    ["the main suite", main],
    ["the Vault-off suite", vaultOff],
  ])("run every project of %s, each in one job", (_name, config) => {
    const projects = (config.projects ?? []).map((p) => p.name ?? "");
    expect(projects.length).toBeGreaterThan(0);
    for (const project of projects) {
      expect(
        browsers.filter((b) => project.startsWith(`${b}-`)),
        `jobs that run ${project}`,
      ).toHaveLength(1);
    }
    for (const browser of browsers) {
      expect(
        projects.some((p) => p.startsWith(`${browser}-`)),
        `projects for ${browser}`,
      ).toBe(true);
    }
  });

  it("choose their projects by the matrix's browser, in both suites", () => {
    expect(start).toBeGreaterThan(0);
    const runs = [...job.matchAll(/^ +run: (.*secure-pages test:e2e.*)$/gm)].map((m) => m[1]);
    expect(runs).toEqual([
      "pnpm --filter @heydovo/secure-pages test:e2e --project='${{ matrix.browser }}-*'",
      "pnpm --filter @heydovo/secure-pages test:e2e:vault-off --project='${{ matrix.browser }}-*'",
    ]);
  });
});
