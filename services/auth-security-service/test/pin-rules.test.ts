import { describe, expect, it } from "vitest";

import { COMMON_PINS, isWeakPin } from "../src/pin-rules";

const PHONE = "+14165550173";

describe("isWeakPin (docs/ALGORITHMS.md §7)", () => {
  it("accepts ordinary 4, 5 and 6 digit PINs", () => {
    for (const pin of ["4829", "73016", "482913", "590417", "8306"]) {
      expect(isWeakPin(pin, PHONE)).toBe(false);
    }
  });

  it("refuses anything but 4 to 6 digits", () => {
    for (const pin of ["", "123", "1234567", "12a4", " 4829", "４８２９"]) {
      expect(isWeakPin(pin, PHONE)).toBe(true);
    }
  });

  it("refuses the same digit throughout", () => {
    for (const pin of ["0000", "77777", "999999", "3333"]) expect(isWeakPin(pin, PHONE)).toBe(true);
  });

  it("refuses sequences up and down", () => {
    for (const pin of [
      "1234",
      "4321",
      "123456",
      "654321",
      "0123",
      "6789",
      "98765",
      "3210",
      "7890",
      "8901",
      "567890",
      "0987",
      "1098",
      "90123",
    ]) {
      // prettier-ignore
      expect(isWeakPin(pin, PHONE)).toBe(true);
    }
    // Not a sequence: a gap, or a turn.
    expect(isWeakPin("1235", PHONE)).toBe(false);
    expect(isWeakPin("1243", PHONE)).toBe(false);
  });

  it("refuses the last digits of the person's phone", () => {
    expect(isWeakPin("0173", PHONE)).toBe(true);
    expect(isWeakPin("50173", PHONE)).toBe(true);
    expect(isWeakPin("550173", PHONE)).toBe(true);
    expect(isWeakPin("0173", "+14165550174")).toBe(false);
    // A longer PIN that ends with the phone's last 4.
    expect(isWeakPin("90173", PHONE)).toBe(true);
    expect(isWeakPin("480173", PHONE)).toBe(true);
    expect(isWeakPin("017348", PHONE)).toBe(false);
  });

  it("refuses every PIN on the common list, which holds 110 distinct PINs of 4 to 6 digits", () => {
    expect(COMMON_PINS.size).toBe(110);
    for (const pin of COMMON_PINS) {
      expect(pin).toMatch(/^\d{4,6}$/);
      expect(isWeakPin(pin, PHONE)).toBe(true);
    }
    for (const pin of ["2580", "1004", "6969", "1990", "12312", "11223", "123123", "112233"]) {
      expect(COMMON_PINS.has(pin)).toBe(true);
    }
  });
});
