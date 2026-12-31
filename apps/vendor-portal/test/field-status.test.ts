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
 * the message takes the focus, and all but the first key, from whoever types. A field either has it
 * as a plain attribute, or spreads `fieldStatus(...)` with a message or without one: never either of
 * them under a condition.
 */
const WRONG = [
  // Written out in an object, as one that comes and goes has to be.
  /\bstatusVariant\s*:/,
  // The attribute with anything but a plain word.
  /\bstatusVariant=(?!"(?:attached|detached)")/,
  // The helper as one side of a choice.
  /(?:\?|:|&&|\|\|)\s*\(?\s*fieldStatus\(/,
];
/** Without comments, and on one line, however it is wrapped. */
const plain = (source: string): string =>
  source
    .replaceAll(/\/\*[\s\S]*?\*\//g, " ")
    .replaceAll(/(?<=^|\s)\/\/.*$/gm, " ")
    .replaceAll(/\s+/g, " ");
const isWrong = (source: string): boolean => WRONG.some((rule) => rule.test(plain(source)));

describe("no field's statusVariant depends on its message", () => {
  it.each([
    '{...(error === undefined ? {} : { status: { type: "error", message }, statusVariant: "detached" })}',
    "{...(error === undefined ? {} : fieldStatus(error))}",
    "{...(error !== undefined ? fieldStatus(error) : {})}",
    "{...(error && fieldStatus(error))}",
    "{...(error === undefined\n  ? {}\n  : fieldStatus(error))}",
    'statusVariant={error === undefined ? "attached" : "detached"}',
  ])("sees %s", (source) => {
    expect(isWrong(source)).toBe(true);
  });

  it.each([
    '<Selector statusVariant="detached" label="Province" />',
    "{...fieldStatus(error === undefined ? undefined : t[error])}",
    "return fieldStatus(message === undefined ? undefined : t[message]);",
    "/* statusVariant: never under a condition */",
    "// ? fieldStatus(error)",
  ])("leaves %s alone", (source) => {
    expect(isWrong(source)).toBe(false);
  });

  it("finds none in the portal", () => {
    const folder = fileURLToPath(new URL("../src/", import.meta.url));
    const files = readdirSync(folder, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll("\\", "/"))
      .filter((name) => /\.tsx?$/.test(name) && name !== "lib/field-status.ts");
    expect(files).toContain("components/SignInForm.tsx");
    expect(files.filter((name) => isWrong(readFileSync(`${folder}${name}`, "utf8")))).toEqual([]);
  });
});
