import { describe, expect, it } from "vitest";

import { vaultPageEnabled, vaultPageFromHeader } from "../src/lib/vault-page";

/** The Vault page's flag (D-156 owner amendment 2026-12-07, item 4), both halves: fail closed. */
describe("vaultPageEnabled (the Worker's variable)", () => {
  it('is on only for exactly "true"', () => {
    expect(vaultPageEnabled({ VAULT_PAGE_ENABLED: "true" })).toBe(true);
    for (const value of [undefined, "false", "TRUE", "1", "", "on", true, 1]) {
      expect(vaultPageEnabled({ VAULT_PAGE_ENABLED: value }), String(value)).toBe(false);
    }
  });
});

describe("vaultPageFromHeader (what the page reads)", () => {
  it('is on only for exactly "on", the value the Worker sets', () => {
    expect(vaultPageFromHeader("on")).toBe(true);
    for (const value of [null, "off", "ON", "true", "", " on", "on "]) {
      expect(vaultPageFromHeader(value), String(value)).toBe(false);
    }
  });
});
