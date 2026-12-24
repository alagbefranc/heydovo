import { Uuid } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidOf, uuidv7 } from "../src/lib/ids";

describe("uuidOf", () => {
  it("gives an id the contracts take, the same for the same text and another for another", async () => {
    const within = uuidv7();
    const texts = Array.from({ length: 50 }, (_, i) => `handoff ${String(i)}`);
    const all = () => Promise.all(texts.map((text) => uuidOf(within, text)));
    const ids = await all();
    expect(ids.every((id) => Uuid.safeParse(id).success)).toBe(true);
    expect(new Set(ids).size).toBe(50);
    expect(await all()).toEqual(ids);
    // Of the same moment as the id it is made within, and never the same id as within another.
    expect(ids.every((id) => id.slice(0, 13) === within.slice(0, 13))).toBe(true);
    expect(await uuidOf(uuidv7(), texts[0] ?? "")).not.toBe(ids[0]);
  });
});
