import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { Config } from "../../src/config";
import type { Place } from "../../src/deps";
import { noOpenOrders, noReviewItems, servedAreaFor } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import { checkEnv } from "../../src/lib/env";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import type { Integration } from "./global-setup";

/**
 * addAddress end to end against Postgres as `svc_user_app` (RLS), with the Worker's real store.
 * Over the AgentApi binding it can only answer UNAVAILABLE today (the bundle has no Mapbox token,
 * and the served area waits for admin-service, step 19), so it runs here in-process with the
 * Worker's own served area on staging (D-141: `SERVED_CITIES_STAGING="ON:toronto"`) and a geocoder
 * answering one fixed place (no test calls Mapbox, services/user-service/CLAUDE.md).
 * Found by the first real run: the user check before geocoding ran a locking read inside a
 * read-only transaction (SQLSTATE 25006), so every addAddress failed.
 */

const setup: Integration = inject("integration");

const TORONTO: Place = { point: { lat: 43.6532, lng: -79.3832 }, city: "Toronto", province: "ON" };
const STAGING = checkEnv(Config, {
  SERVICE_NAME: "user-service",
  ENVIRONMENT: "staging",
  SERVED_CITIES_STAGING: "ON:toronto",
});

function handlers(place = TORONTO) {
  return createHandlers({
    store: postgresStore(
      hyperdriveConnect(
        (env as unknown as { HYPERDRIVE: Hyperdrive }).HYPERDRIVE,
        createLogger({ service: "user-service", correlationId: uuidv7() }),
      ),
    ),
    now: () => Date.now(),
    logger: (correlationId) => createLogger({ service: "user-service", correlationId }),
    geocoder: { geocode: () => Promise.resolve({ ...place, placeId: "dXJuOm1ieGFkcjp0ZXN0" }) },
    servedArea: servedAreaFor(STAGING),
    openOrders: noOpenOrders,
    reviewItems: noReviewItems,
  });
}

const call = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;
const ADDRESS = {
  line1: "100 Queen St W",
  city: "Toronto",
  province: "ON",
  postalCode: "M5H 2N2",
  country: "CA",
};

describe.skipIf(setup.skip !== undefined)(
  `addAddress against the real database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("saves the first address as the default, in a served city on staging", async () => {
      const h = handlers();
      const { user } = (await h.createPending(
        { phoneE164: `+1204555${uuidv7().replace(/\D/g, "").slice(-4)}`, idempotencyKey: key() },
        call(),
      )) as { user: { userId: string } };
      const saved = await h.addAddress(
        { userId: user.userId, address: ADDRESS, idempotencyKey: key() },
        call(),
      );
      expect(saved).toMatchObject({ isDefault: true, address: { point: TORONTO.point } });
      const listed = (await h.listAddresses({ userId: user.userId }, call())) as {
        items: unknown[];
      };
      expect(listed.items).toHaveLength(1);
    });

    it("another city is NOT_SERVED and saves nothing", async () => {
      const h = handlers({
        point: { lat: 45.4215, lng: -75.6972 },
        city: "Ottawa",
        province: "ON",
      });
      const { user } = (await h.createPending(
        { phoneE164: `+1204555${uuidv7().replace(/\D/g, "").slice(-4)}`, idempotencyKey: key() },
        call(),
      )) as { user: { userId: string } };
      await expect(
        h.addAddress({ userId: user.userId, address: ADDRESS, idempotencyKey: key() }, call()),
      ).rejects.toMatchObject({ code: "NOT_SERVED" });
      const listed = (await h.listAddresses({ userId: user.userId }, call())) as {
        items: unknown[];
      };
      expect(listed.items).toHaveLength(0);
    });
  },
);
