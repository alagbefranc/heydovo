import { describe, expect, it } from "vitest";

import { holdReason, maskCards } from "../src/moderation";

/**
 * Moderation is deterministic code, tested here on its own. Everything a review does through the
 * store (eligibility, one per order, replies, the vendor's list, the hide) is tested against the
 * real Worker and Postgres in test/integration/reviews.test.ts (D-126 item 3).
 */

describe("moderation", () => {
  it.each([
    ["call me at 204-555-0142", "personal_data"],
    ["+44 20 7946 0958 anytime", "personal_data"],
    ["write to me@example.com", "personal_data"],
    ["see www.example.com", "personal_data"],
    ["my card 4111 1111 1111 1111 was charged", "personal_data"],
    ["they hid [REDACTED] here", "personal_data"],
    ["what a fucking mess", "abuse"],
    ["quelle merde", "abuse"],
  ])("holds %j (%s)", (text, reason) => {
    expect(holdReason(text)).toBe(reason);
  });

  it.each([
    "Great bread, order D12345 came in 25 minutes for $34.47",
    "2 x 500 g of rice, unit 4821 at 1250 Main St",
    "Très bon service, merci!",
  ])("publishes %j", (text) => {
    expect(holdReason(text)).toBeUndefined();
  });

  it("masks a card number before it is stored, typed whole or in groups", () => {
    expect(maskCards("card 4111111111111111 ok")).toBe("card [REDACTED_CARD] ok");
    expect(maskCards("4111-1111-1111-1111")).toBe("[REDACTED_CARD]");
    // Not a card: fails Luhn, or too short.
    expect(maskCards("4111 1111 1111 1112")).toBe("4111 1111 1111 1112");
    expect(maskCards("order 123456")).toBe("order 123456");
  });
});
