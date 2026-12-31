import { describe, expect, it } from "vitest";

import { noticeText } from "../src/lib/words";
import { SAID } from "../src/worker/session";

describe("what the sign-in page says first", () => {
  it("has its own words for each thing the Worker may say", () => {
    const words = SAID.map(noticeText);
    expect(new Set(words).size).toBe(SAID.length);
    for (const line of words) expect(line).toMatch(/^[A-Z].*\.$/s);
  });

  it("says nothing for anything else", () => {
    for (const said of [undefined, "", "signed-out", "toString", "<b>out</b>"])
      expect(noticeText(said)).toBeUndefined();
  });

  it("says where the person is signed out, no more than that", () => {
    expect(noticeText("out")).toBe("You're signed out.");
    expect(noticeText("out-local")).toMatch(/on this browser/);
    expect(noticeText("idle")).toMatch(/30 minutes/);
  });
});
