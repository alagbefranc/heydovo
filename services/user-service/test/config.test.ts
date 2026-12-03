import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { checkEnv } from "../src/lib/env";
import { FAKE_MAPS_API_KEY } from "./fake-token";

const BASE = { SERVICE_NAME: "user-service", ENVIRONMENT: "local", LOG_LEVEL: "info" };

describe("Config (docs/ENV.md)", () => {
  it("serves without MAPS_API_KEY (only addAddress is unavailable) and with a token-shaped one", () => {
    expect(checkEnv(Config, BASE).MAPS_API_KEY).toBeUndefined();
    expect(checkEnv(Config, { ...BASE, MAPS_API_KEY: FAKE_MAPS_API_KEY }).MAPS_API_KEY).toBe(
      FAKE_MAPS_API_KEY,
    );
  });

  it("refuses a malformed token, naming the variable and never its value", () => {
    for (const bad of [
      "",
      "not-a-token",
      "pk.short",
      `pk.${"a".repeat(30)}&x=1`,
      `tk.${"a".repeat(30)}`,
    ]) {
      let message = "";
      try {
        checkEnv(Config, { ...BASE, MAPS_API_KEY: bad });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe("Environment is not valid: MAPS_API_KEY: invalid");
    }
  });
});
