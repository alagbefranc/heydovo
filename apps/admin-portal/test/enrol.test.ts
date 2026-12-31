import { describe, expect, it } from "vitest";

import { grouped, qrSrc, setupOf } from "../src/lib/enrol";

const uri = "otpauth://totp/Hey%20Dovo%20staff:ada@heydovo.example?secret=JBSWY3DPEHPK3PXP";

describe("what the authenticator screen takes from the Worker", () => {
  it("reads the key, its address and the picture", () => {
    expect(setupOf({ secret: "JBSWY3DP", uri, qr: "<svg/>" })).toEqual({
      ...{ secret: "JBSWY3DP", uri, qr: "<svg/>" },
    });
    expect(setupOf({ secret: "JBSWY3DP", uri })?.qr).toBeUndefined();
  });

  it("makes a link only of an authenticator's address", () => {
    for (const bad of ["https://x.example", "javascript:alert(1)", "otpauth://hotp/x", "", 7])
      expect(setupOf({ secret: "JBSWY3DP", uri: bad })).toBeUndefined();
    expect(setupOf({ uri })).toBeUndefined();
  });

  it("shows the key in fours, and the picture as an image address, never as markup", () => {
    expect(grouped("ABCDEFGHIJ")).toBe("ABCD EFGH IJ");
    expect(qrSrc('<svg onload="x">')).toBe("data:image/svg+xml,%3Csvg%20onload%3D%22x%22%3E");
  });
});
