import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  STAMP_ENVIRONMENTS,
  environmentFromRequiredServerFiles,
  stampModule,
  writeBuildStamp,
} from "../scripts/build-stamp.mjs";
import { BUILD_ENVIRONMENTS } from "../src/config/environment";

/**
 * scripts/build-stamp.mjs writes the environment the Next.js build was made for (the value
 * next.config.ts inlined, read back from the build's own required-server-files.json) into
 * `.open-next/build-stamp.mjs`, which worker.ts imports (test/secure-worker.test.ts covers the
 * check itself).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeBuild(env: unknown): string {
  const app = mkdtempSync(join(tmpdir(), "stamp-"));
  dirs.push(app);
  const next = join(app, ".open-next", "server-functions", "default", "apps", "website", ".next");
  mkdirSync(next, { recursive: true });
  writeFileSync(
    join(next, "required-server-files.json"),
    JSON.stringify({ version: 1, config: { env: { HEYDOVO_BUILD_ENVIRONMENT: env } } }),
  );
  return app;
}

describe("the build stamp script", () => {
  it("knows the same environments as the site", () => {
    expect([...STAMP_ENVIRONMENTS]).toEqual([...BUILD_ENVIRONMENTS]);
  });

  it.each(["local", "staging", "production"])(
    "stamps a %s build from the build's own output",
    (env) => {
      const app = fakeBuild(env);
      expect(writeBuildStamp(app)).toBe(env);
      const written = readFileSync(join(app, ".open-next", "build-stamp.mjs"), "utf8");
      expect(written).toContain(`export const BUILD_ENVIRONMENT = "${env}";`);
      expect(written).toBe(stampModule(env));
    },
  );

  it.each([undefined, "", "prod", "Production", 1])(
    "refuses a build that names no valid environment (%j), writing nothing",
    (env) => {
      const app = fakeBuild(env);
      expect(() => writeBuildStamp(app)).toThrow(/no valid environment/);
      expect(() => readFileSync(join(app, ".open-next", "build-stamp.mjs"))).toThrow();
    },
  );

  it("refuses when there is no OpenNext build", () => {
    const app = mkdtempSync(join(tmpdir(), "stamp-"));
    dirs.push(app);
    mkdirSync(join(app, ".open-next", "server-functions", "default"), { recursive: true });
    expect(() => writeBuildStamp(app)).toThrow(/Run the OpenNext build first/);
  });

  it("reads only config.env.HEYDOVO_BUILD_ENVIRONMENT", () => {
    expect(
      environmentFromRequiredServerFiles(
        JSON.stringify({ config: { env: { HEYDOVO_BUILD_ENVIRONMENT: "staging" } } }),
      ),
    ).toBe("staging");
    expect(() =>
      environmentFromRequiredServerFiles(JSON.stringify({ ENVIRONMENT: "production" })),
    ).toThrow();
    expect(() => stampModule("prod")).toThrow();
  });
});
