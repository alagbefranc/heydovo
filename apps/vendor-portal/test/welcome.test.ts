import { describe, expect, it } from "vitest";

import { markWelcome, takeWelcome } from "../src/lib/welcome";

/** A tab's sessionStorage, as the browser keeps it. */
function storage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => {
      map.clear();
    },
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe("the signed-in moment after the code step", () => {
  it("shows once after the code step, then never again in that tab", () => {
    const s = storage();
    markWelcome(s);
    expect(takeWelcome(s)).toBe(true);
    expect(takeWelcome(s)).toBe(false);
  });

  it("does not show on a plain visit", () => {
    expect(takeWelcome(storage())).toBe(false);
  });

  it("never breaks the page when storage is refused", () => {
    const refusing = storage();
    refusing.getItem = () => {
      throw new Error("SecurityError");
    };
    refusing.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    expect(() => {
      markWelcome(refusing);
    }).not.toThrow();
    expect(takeWelcome(refusing)).toBe(false);
  });
});
