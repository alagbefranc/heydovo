import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fieldStatus } from "../src/lib/field-status";

describe("fieldStatus", () => {
  it("says the message under the field, and nothing when there is none", () => {
    expect(fieldStatus("Enter a name.")).toEqual({
      status: { type: "error", message: "Enter a name." },
      statusVariant: "detached",
    });
    expect(fieldStatus(undefined)).not.toHaveProperty("status");
  });

  it("keeps the placement when the message goes: another one draws the input anew", () => {
    expect(fieldStatus(undefined).statusVariant).toBe(fieldStatus("Enter a name.").statusVariant);
  });
});

/**
 * Astryx puts the input in another element for each `statusVariant`, so one that comes and goes with
 * the message takes the focus, and all but the first key, from whoever types. Written out it is one
 * plain attribute, always there; with a message that may be there or not, `fieldStatus` writes it.
 */
describe("no field's statusVariant depends on its message", () => {
  const folder = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter(
    (name) => /\.tsx?$/.test(name) && name !== "lib/field-status.ts",
  );

  it("reads the components", () => {
    expect(files).toContain("components/SignInForm.tsx");
  });

  it("finds it only as a plain attribute", () => {
    const wrong = files.flatMap((name) =>
      readFileSync(`${folder}${name}`, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          /\bstatusVariant\b/.test(line.replaceAll(/^\s*statusVariant="detached"$/g, ""))
            ? [`${name}:${String(i + 1)}`]
            : [],
        ),
    );
    expect(wrong).toEqual([]);
  });
});
