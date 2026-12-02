import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MARKS } from "../src/lib/photos";

/**
 * The third-party marks are official files, unaltered (docs/design/website/brand/README.md, D-071):
 * its "Checksums" block records the SHA-256 of every file in that folder and of the marks the site
 * serves. A changed, added or missing file fails here until the block is updated with it.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BRAND = "docs/design/website/brand";

function recorded(): Map<string, string> {
  const readme = readFileSync(join(ROOT, BRAND, "README.md"), "utf8");
  const section = readme.slice(readme.indexOf("## Checksums"));
  const block = /```text\n([\s\S]*?)\n```/.exec(section)?.[1] ?? "";
  const entries = block.split("\n").map((line) => {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (match === null) throw new Error(`Not a sha256sum line: ${JSON.stringify(line)}`);
    return [match[2] ?? "", match[1] ?? ""] as const;
  });
  return new Map(entries);
}

function filesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(join(ROOT, path)).isDirectory() ? filesUnder(path) : [path];
  });
}

const sha256 = (path: string): string =>
  createHash("sha256")
    .update(readFileSync(join(ROOT, path)))
    .digest("hex");

describe("brand files match their recorded checksums", () => {
  const hashes = recorded();

  it("records every official file and every served mark", () => {
    const expected = [
      ...filesUnder(BRAND).filter((path) => path !== `${BRAND}/README.md`),
      ...Object.values(MARKS).map((mark) => `apps/website/public${mark.src}`),
    ];
    expect(expected.length).toBeGreaterThanOrEqual(7);
    expect(new Set(hashes.keys())).toEqual(new Set(expected));
  });

  it.each([...recorded().entries()])("%s", (path, hash) => {
    expect(sha256(path)).toBe(hash);
  });

  it("serves Muse's mark as the official file itself", () => {
    expect(hashes.get(`apps/website/public${MARKS.muse.src}`)).toBe(
      hashes.get(`${BRAND}/muse/app-squiggle.svg`),
    );
  });
});
