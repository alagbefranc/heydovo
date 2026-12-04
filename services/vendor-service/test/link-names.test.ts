import { describe, expect, it } from "vitest";

import { addressLooksLikeLink, looksLikeLink } from "../src/shared";

/** docs/ALGORITHMS.md §23, D-128 item 3 and D-132 item 3: what reads as a link in a store's name. */
describe("looksLikeLink", () => {
  it.each([
    "https://evil.example",
    "http:x",
    "tel:+12045550100",
    "mailto:a@b",
    "Shop at www.cheap",
    "WWW.Deals",
    "bit.ly/x",
    "heydovo-secure.co",
    "pay.shop",
    "freshfood.ca",
    "FreshFood.CA",
    "shop.example.com",
    "epicerie.quebec",
    "heydovo-refund.icu",
    "evil.xn--p1ai",
    "evil.рф",
    "evil.com.zz",
    "Best Food ｗｗｗ．deals", // fullwidth, folded by NFKC
    "Deals 192.0.2.1/pay",
    "1https://3232235777/x",
    "evil\u3002com",
    "evil\uff61com",
    "evil.\u200bcom",
    "t\u2060.co",
    "evil.c\u00adom",
  ])("refuses %s", (name) => {
    expect(looksLikeLink(name)).toBe(true);
  });

  it.each([
    "Mama Ada African Market",
    "St. Laurent Market",
    "A.B. Foods",
    "Ama's Foods Inc.",
    "Open 9:30 to 5",
    "Joe & Sons (No. 2)",
    "Épicerie Québec",
    "Re:Fresh",
    "Taste:Africa",
    "Mon-Fri: 9-5",
    "No. 1 Market",
    "Mr.Sub",
    "St.Viateur",
    "Mr.Pizza", // a real ending, but not on the fixed list (D-132 item 3)
  ])("accepts %s", (name) => {
    expect(looksLikeLink(name)).toBe(false);
  });
});

describe("addressLooksLikeLink", () => {
  it("checks every line a vendor writes", () => {
    const home = { line1: "1 Main St", city: "Winnipeg" };
    expect(addressLooksLikeLink(home)).toBe(false);
    expect(addressLooksLikeLink({ ...home, line2: "Unit 4" })).toBe(false);
    expect(addressLooksLikeLink({ ...home, line2: "pay at bit.ly/x" })).toBe(true);
    expect(addressLooksLikeLink({ ...home, city: "www.win" })).toBe(true);
  });
});
