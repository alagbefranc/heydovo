import { readFileSync } from "node:fs";

import { authSecurityMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { checkRefusal, signInError } from "../src/lib/refusals";
import { STATUS } from "../src/worker/http";

/** Every code api-gateway can answer for a refused staff check has its own words (finding 5). */

/** What any service may answer besides its declared errors: read where the sdk keeps the list. */
const anyServiceCodes = (): string[] => {
  const source = readFileSync(
    new URL("../../../packages/sdk/src/errors.ts", import.meta.url),
    "utf8",
  );
  const list = /ANY_SERVICE_CODES[^=]*=[^[]*\[([^\]]*)\]/.exec(source)?.[1] ?? "";
  return [...list.matchAll(/"([A-Z_]+)"/g)].flatMap((m) => m[1] ?? []);
};

/** What the gateway's own proof check answers for a staff session, read from its source. */
const proofCodes = (): string[] => {
  const source = readFileSync(
    new URL("../../../services/api-gateway/src/gateway.ts", import.meta.url),
    "utf8",
  );
  const list = /staff_session:\s*\[([^\]]*)\]/.exec(source)?.[1] ?? "";
  return [...list.matchAll(/"([A-Z_]+)"/g)].flatMap((m) => m[1] ?? []);
};

const CODES = [
  ...new Set([
    ...anyServiceCodes(),
    ...proofCodes(),
    ...authSecurityMethods.listBlocks.errors,
    ...authSecurityMethods.verifyStaffSession.errors,
  ]),
];

describe("a refused staff check", () => {
  it("knows where the gateway's codes come from", () => {
    expect(anyServiceCodes()).toEqual(expect.arrayContaining(["UNAUTHENTICATED", "UNAVAILABLE"]));
    expect(proofCodes()).toEqual(["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"]);
    expect(CODES.length).toBeGreaterThanOrEqual(12);
  });

  it("says something of its own for each code, and the Worker passes each on", () => {
    const seen = new Map<string, string>();
    for (const code of [...CODES, "LOST"]) {
      const { title, body } = checkRefusal(code);
      expect(title.length, code).toBeGreaterThan(5);
      expect(body.length, code).toBeGreaterThan(40);
      for (const words of [title, body]) {
        expect(seen.get(words), `${code} repeats another's words`).toBeUndefined();
        seen.set(words, code);
      }
      if (code !== "LOST") expect(Object.hasOwn(STATUS, code), code).toBe(true);
    }
  });

  it("names every cause a code can have, not only the usual one", () => {
    const { body: unauthenticated } = checkRefusal("UNAUTHENTICATED");
    // No Access token, one that ran out, or one for another email: the gateway says the same.
    expect(unauthenticated).toMatch(/run out/);
    expect(unauthenticated).toMatch(/different email/);
    const { body: forbidden } = checkRefusal("FORBIDDEN");
    // No staff record, a sign-in that is a store's too, or an address the gateway does not know.
    expect(forbidden).toMatch(/no staff access/);
    expect(forbidden).toMatch(/store/);
    expect(forbidden).toMatch(/web address/);
    expect(checkRefusal("TWO_FACTOR_REQUIRED").body).toMatch(/code/);
  });

  it("offers a reload where only a new visit can help (Google's sign-in), else another try", () => {
    expect(checkRefusal("UNAUTHENTICATED").way).toBe("reload");
    expect(checkRefusal("LOST").way).toBe("reload");
    expect(checkRefusal("UNAVAILABLE").way).toBe("again");
    expect(checkRefusal("RATE_LIMITED").way).toBe("again");
    // Trying again cannot change these: signing out is the way on.
    expect(checkRefusal("TWO_FACTOR_REQUIRED").way).toBe("out");
  });

  it("does not pretend to know a code it does not", () => {
    expect(checkRefusal("SOMETHING_NEW").body).toMatch(/doesn't know yet/);
    expect(checkRefusal("toString").body).toBe(checkRefusal("SOMETHING_NEW").body);
  });
});

describe("a refused sign-in step", () => {
  it("has words for each code the Worker gives there", () => {
    const codes = [
      ...["INVALID_CREDENTIALS", "CODE_INVALID", "CAPTCHA_FAILED", "RATE_LIMITED"],
      ...["TWO_FACTOR_REQUIRED", "VALIDATION_FAILED", "FORBIDDEN", "UNAVAILABLE", "LOST"],
    ];
    const words = codes.map(signInError);
    expect(new Set(words).size).toBe(codes.length);
    expect(signInError("toString")).toBe(signInError("UNAVAILABLE"));
    // A wrong email and a wrong password are never told apart (docs/AUTH.md §3).
    expect(signInError("INVALID_CREDENTIALS")).toMatch(/email and password/);
  });
});
