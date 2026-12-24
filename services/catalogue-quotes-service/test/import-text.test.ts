import { IMPORT_PRICE_TEXT_MAX } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { cellCents, cellText, priceIn } from "../src/import-text";

/**
 * A cell of a store's file as text and as a price. The first tables are the vendor portal's own
 * (apps/vendor-portal/test/import-items.test.ts, D-224): the same text gives the same cents on both
 * sides, so what the page shows is what is saved.
 */

describe("a price", () => {
  it.each<[string, number]>([
    ["12.99", 1299],
    ["$12.99", 1299],
    ["12,99 $", 1299],
    ["12,99\u00a0$", 1299],
    ["1 299,00", 129_900],
    ["1\u202f299,00 $", 129_900],
    ["1,299.00", 129_900],
    ["$1,299.00", 129_900],
    ["1.299,00", 129_900],
    ["12 345", 1_234_500],
    ["12", 1200],
    ["12.9", 1290],
    ["12.9900", 1299],
    [".99", 99],
    ["CAD 12.99", 1299],
    ["12.99 CAD", 1299],
    ["CA$12.99", 1299],
    ["C$ 12.99", 1299],
    ["99,999.99", 9_999_999],
  ])("%j is %i cents", (text, cents) => {
    expect(cellCents(text)).toBe(cents);
    expect(priceIn(text)).toEqual({ cents });
  });

  it.each([
    "1,299",
    "1.299",
    "12.990",
    "12.995",
    "1,29,900",
    "1 29",
    "",
    "0",
    "0.00",
    "-5.00",
    "(5.00)",
    "2 for $5",
    "2/5.00",
    "5-7",
    "12.99/lb",
    "12.99 USD",
    "US$12.99",
    "€12.99",
    "market price",
    "12.99.1",
    "1e3",
    "100,000.00",
    "١٢",
  ])("%j is not guessed", (text) => {
    expect(cellCents(text)).toBeUndefined();
    expect(priceIn(text)).toHaveProperty("flag");
  });
});

describe("why a price could not be read", () => {
  it.each([
    "small 8 / large 12",
    "8.00/12.00",
    "5-7",
    "$5 – $7",
    "petit 6,50 $, grand 9,50 $",
    "2 for $5",
  ])("%j has two prices in it", (text) => {
    expect(priceIn(text)).toEqual({ flag: "two_prices" });
  });

  it.each([
    "market price",
    "Market Price",
    "MP",
    "M.P.",
    "mkt",
    "Prix du marché",
    "selon arrivage",
    "Prix du jour",
  ])("%j is the market's price", (text) => {
    expect(priceIn(text)).toEqual({ flag: "market_price" });
  });

  it.each(["", "ask us", "12.99/lb", "1,299", "12.99 USD", "0", "camper", "supermarket", "sample"])(
    "%j is no price our code can read",
    (text) => {
      expect(priceIn(text)).toEqual({ flag: "no_price" });
    },
  );

  it("is never read from a cell longer than a draft keeps", () => {
    // Cut to 60 characters it would say "12.99", or two prices.
    const spaced = `12.99${" ".repeat(3)}${"x".repeat(IMPORT_PRICE_TEXT_MAX)}`;
    expect(priceIn(spaced)).toEqual({ flag: "no_price" });
    expect(priceIn(`8 / 12 ${"x".repeat(IMPORT_PRICE_TEXT_MAX)}`)).toEqual({ flag: "no_price" });
    expect(priceIn("9".repeat(IMPORT_PRICE_TEXT_MAX + 1))).toEqual({ flag: "no_price" });
  });
});

describe("a cell's text", () => {
  it("is on one line, without what cannot be seen", () => {
    expect(cellText("  Long\r\ngrain\t rice\u00a0\u200b ")).toBe("Long grain rice");
    expect(cellText("Rice\u202egnp.exe")).toBe("Ricegnp.exe");
    expect(cellText("e\u0301pice\u0000s")).toBe("épice s");
  });

  it.each<[string, string]>([
    ['=HYPERLINK("http://evil.example","Rice")', 'HYPERLINK("http://evil.example","Rice")'],
    ["=1+1", "1+1"],
    ["+Rice", "Rice"],
    ["-Rice", "Rice"],
    ["@SUM(A1)", "SUM(A1)"],
    [" \t=cmd|' /C calc'!A0", "cmd|' /C calc'!A0"],
    ["=+-@Rice", "Rice"],
    ["= = Rice", "Rice"],
    ["＝1+1", "1+1"],
    ["\u200b=1+1", "1+1"],
    ['="Rice"', "Rice"],
    ["-", ""],
  ])("%j can never start a formula: %j", (text, plain) => {
    expect(cellText(text)).toBe(plain);
  });

  it("holds no half of a character: the database would refuse the whole row for ever", () => {
    expect(cellText("Rice \ud83c")).toBe("Rice \ufffd");
    expect(cellText("Rice \ud83c\udf5a")).toBe("Rice \ud83c\udf5a");
  });
});
