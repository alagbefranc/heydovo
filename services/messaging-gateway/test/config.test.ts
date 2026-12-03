import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { checkEnv } from "../src/lib/env";
import { FAKE_OPT_OUT_HASH_KEY, FAKE_TELNYX_PUBLIC_KEY } from "./fake-keys";

const GOOD = {
  SERVICE_NAME: "messaging-gateway",
  ENVIRONMENT: "local",
  LOG_LEVEL: "info",
  TELNYX_PUBLIC_KEY: FAKE_TELNYX_PUBLIC_KEY,
  OPT_OUT_HASH_KEY: FAKE_OPT_OUT_HASH_KEY,
};

const problem = (env: Record<string, unknown>) => {
  try {
    checkEnv(Config, env);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

describe("Config (docs/ENV.md)", () => {
  it("accepts the keys' shapes", () => {
    expect(checkEnv(Config, GOOD).TELNYX_PUBLIC_KEY).toBe(FAKE_TELNYX_PUBLIC_KEY);
  });

  it("refuses a missing or malformed key, naming it and never its value", () => {
    expect(problem({ ...GOOD, TELNYX_PUBLIC_KEY: undefined })).toBe(
      "Environment is not valid: TELNYX_PUBLIC_KEY: missing",
    );
    for (const bad of ["", "fake_public_key", "AAAA", `${FAKE_TELNYX_PUBLIC_KEY}A`]) {
      expect(problem({ ...GOOD, TELNYX_PUBLIC_KEY: bad })).toBe(
        "Environment is not valid: TELNYX_PUBLIC_KEY: invalid",
      );
    }
    for (const bad of ["short", "a".repeat(31), `${"a".repeat(20)} ${"a".repeat(20)}`]) {
      const message = problem({ ...GOOD, OPT_OUT_HASH_KEY: bad });
      expect(message).toBe("Environment is not valid: OPT_OUT_HASH_KEY: invalid");
      expect(message).not.toContain(bad);
    }
  });
});
