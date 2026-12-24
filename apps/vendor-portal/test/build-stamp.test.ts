import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { STAMP_ENVIRONMENTS, writeBuildStamp } from "../scripts/build-stamp.mjs";
import { BUILD_ENVIRONMENTS } from "../src/config/environment";

/**
 * scripts/build-stamp.mjs writes what the Next.js build was made with (the values next.config.ts
 * inlined, read back from the build's own required-server-files.json) into
 * `.open-next/build-stamp.mjs`, which worker.ts imports: the environment the Worker may serve in,
 * and whether the Earnings page is on (test/portal-worker-auth.test.ts holds what the Worker does
 * with it).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stampOf(env: Record<string, unknown>): string {
  const app = mkdtempSync(join(tmpdir(), "stamp-"));
  dirs.push(app);
  const next = join(app, ".open-next/server-functions/default/apps/vendor-portal/.next");
  mkdirSync(next, { recursive: true });
  writeFileSync(join(next, "required-server-files.json"), JSON.stringify({ config: { env } }));
  writeBuildStamp(app);
  return readFileSync(join(app, ".open-next/build-stamp.mjs"), "utf8");
}

describe("the build stamp script", () => {
  it("knows the same environments as the portal", () => {
    expect([...STAMP_ENVIRONMENTS]).toEqual([...BUILD_ENVIRONMENTS]);
  });

  it("names the environment on a line of its own (deploy-staging.yml looks for it)", () => {
    for (const env of BUILD_ENVIRONMENTS) {
      expect(stampOf({ HEYDOVO_BUILD_ENVIRONMENT: env }).split("\n")).toContain(
        `export const BUILD_ENVIRONMENT = "${env}";`,
      );
    }
    for (const env of [undefined, "", "prod"]) {
      expect(() => stampOf({ HEYDOVO_BUILD_ENVIRONMENT: env })).toThrow(/no valid environment/);
    }
  });

  it("turns Earnings on only for a build made with the flag at exactly 'true', as the page does", () => {
    const line = (flag: unknown) =>
      stampOf({ HEYDOVO_BUILD_ENVIRONMENT: "local", NEXT_PUBLIC_VP_EARNINGS_ENABLED: flag })
        .split("\n")
        .find((l) => l.includes("EARNINGS"));
    expect(line("true")).toBe("export const EARNINGS_ENABLED = true;");
    for (const flag of [undefined, "", "false", "TRUE", "1", true]) {
      expect(line(flag), String(flag)).toBe("export const EARNINGS_ENABLED = false;");
    }
  });
});
