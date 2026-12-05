import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { noOpenOrders, noReviewItems } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import type { Integration } from "./global-setup";

/**
 * addAddress end to end against Postgres as `svc_user_app` (RLS), with the Worker's real store.
 * Over the AgentApi binding it can only answer UNAVAILABLE today (the bundle has no Mapbox token,
 * and the served area waits for admin-service, step 19), so it runs here in-process with the two
 * stand-ins the Worker itself will swap in: a geocoder answering one fixed point (no test calls
 * Mapbox, services/user-service/CLAUDE.md) and a served area that is a box around Winnipeg.
 * Found by the first real run: the user check before geocoding ran a locking read inside a
 * read-only transaction (SQLSTATE 25006), so every addAddress failed.
 */

const setup: Integration = inject("integration");

const WINNIPEG = { lat: 49.8951, lng: -97.1384 };

function handlers(point = WINNIPEG) {
  return createHandlers({
    store: postgresStore(
      hyperdriveConnect(
        (env as unknown as { HYPERDRIVE: Hyperdrive }).HYPERDRIVE,
        createLogger({ service: "user-service", correlationId: uuidv7() }),
      ),
    ),
    now: () => Date.now(),
    logger: (correlationId) => createLogger({ service: "user-service", correlationId }),
    geocoder: { geocode: () => Promise.resolve({ point, placeId: "dXJuOm1ieGFkcjp0ZXN0" }) },
    servedArea: {
      contains: (p) =>
        Promise.resolve(Math.abs(p.lat - 49.9) < 0.5 && Math.abs(p.lng + 97.1) < 0.5),
    },
    openOrders: noOpenOrders,
    reviewItems: noReviewItems,
  });
}

const call = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;
const ADDRESS = {
  line1: "100 Main St",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 1A1",
  country: "CA",
};

describe.skipIf(setup.skip !== undefined)(
  `addAddress against the real database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("saves the first address as the default, inside the served area", async () => {
      const h = handlers();
      const { user } = (await h.createPending(
        { phoneE164: `+1204555${uuidv7().replace(/\D/g, "").slice(-4)}`, idempotencyKey: key() },
        call(),
      )) as { user: { userId: string } };
      const saved = await h.addAddress(
        { userId: user.userId, address: ADDRESS, idempotencyKey: key() },
        call(),
      );
      expect(saved).toMatchObject({ isDefault: true, address: { point: WINNIPEG } });
      const listed = (await h.listAddresses({ userId: user.userId }, call())) as {
        items: unknown[];
      };
      expect(listed.items).toHaveLength(1);
    });

    it("outside the served area is NOT_SERVED and saves nothing", async () => {
      const h = handlers({ lat: 51.0447, lng: -114.0719 });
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
