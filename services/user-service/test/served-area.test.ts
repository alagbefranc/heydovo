import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { servedAreaFor } from "../src/deps";
import { checkEnv } from "../src/lib/env";

/** D-141 item (a): the staging-only list of served cities; elsewhere the fail-closed stand-in. */

const POINT = { lat: 43.6532, lng: -79.3832 };
const area = (ENVIRONMENT: string) =>
  servedAreaFor(
    checkEnv(Config, {
      SERVICE_NAME: "user-service",
      ENVIRONMENT,
      SERVED_CITIES_STAGING: "ON:toronto",
    }),
  );

describe("servedAreaFor (D-141)", () => {
  it("on staging serves Toronto, by the geocoded city and province", async () => {
    await expect(
      area("staging").contains({ point: POINT, city: "Toronto", province: "ON" }),
    ).resolves.toBe(true);
  });

  it("on staging refuses another city, the same name in another province, or no city", async () => {
    const staging = area("staging");
    for (const place of [
      { point: POINT, city: "Mississauga", province: "ON" },
      { point: POINT, city: "Toronto", province: "QC" },
      { point: POINT, province: "ON" },
      { point: POINT, city: "Toronto" },
    ]) {
      await expect(staging.contains(place)).resolves.toBe(false);
    }
  });

  it("in production and locally it still fails closed, even with the setting", async () => {
    for (const env of ["prod", "local"]) {
      await expect(
        area(env).contains({ point: POINT, city: "Toronto", province: "ON" }),
      ).rejects.toThrow("not built yet");
    }
  });
});
