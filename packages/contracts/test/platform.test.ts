import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BACKUP_ENTRYPOINTS, ERASE_COPIES } from "../src";
import { eraseCopiesFixtures } from "./fixtures/rpc/r2-backup";

/** Contracts of platform Workers outside the service registry (D-061): same rules as the rest. */
describe("r2-backup.eraseCopies", () => {
  it("is a draft until the owner reviews it", () => {
    expect(ERASE_COPIES.status).toBe("draft");
  });

  it("accepts every valid fixture and rejects every invalid one", () => {
    for (const [schema, examples] of [
      [ERASE_COPIES.input, eraseCopiesFixtures.input],
      [ERASE_COPIES.output, eraseCopiesFixtures.output],
    ] as const) {
      expect(examples.valid.length).toBeGreaterThan(0);
      expect(examples.invalid.length).toBeGreaterThan(0);
      for (const example of examples.valid) expect(schema.safeParse(example).success).toBe(true);
      for (const example of examples.invalid) expect(schema.safeParse(example).success).toBe(false);
    }
  });

  it("is named in docs/CONTRACTS.md, entrypoint by entrypoint", () => {
    const doc = readFileSync(
      fileURLToPath(new URL("../../../docs/CONTRACTS.md", import.meta.url)),
      "utf8",
    );
    for (const name of Object.keys(BACKUP_ENTRYPOINTS))
      expect(doc).toContain(`${name}.eraseCopies`);
  });
});
