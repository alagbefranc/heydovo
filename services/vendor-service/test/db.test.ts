import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { areaWkt, contextOf, postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap25 from "../../../infra/db/tests/25_vendors.sql?raw";
import pgtap45 from "../../../infra/db/tests/45_vendors_setup.sql?raw";
import pgtap46 from "../../../infra/db/tests/46_vendors_document_files.sql?raw";

const pgtap = pgtap25 + pgtap45 + pgtap46;

interface Recorded {
  text: string;
  values: readonly unknown[];
}

/** A connection that records every statement and answers from `answers` (by exact text). */
function recorder(answers: Record<string, unknown[]> = {}, fail?: string) {
  const queries: Recorded[] = [];
  let ended = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (text === fail) return Promise.reject(Object.assign(new Error("boom"), { code: "40001" }));
      return Promise.resolve({ rows: answers[text] ?? [] });
    },
    end() {
      ended += 1;
      return Promise.resolve();
    },
  };
  return { queries, connect: () => Promise.resolve(connection), ended: () => ended };
}

const STATEMENTS = Object.entries(db as Record<string, unknown>).filter(
  (entry): entry is [string, string] => entry[0].endsWith("_SQL") && typeof entry[1] === "string",
);

describe("the data module", () => {
  it("pgTAP 25, 45 and 46 run every statement verbatim as svc_vendor_app", () => {
    expect(STATEMENTS.length).toBeGreaterThan(40);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`$sql$${sql}$sql$`), name).toBe(true);
    }
  });

  it("runs each unit of work in one transaction with the whole context set locally, then ends it", async () => {
    const r = recorder();
    const vendorId = uuidv7();
    await withActor(
      r.connect,
      { kind: "vendor", vendorId, role: "manager", status: "approved" },
      () => Promise.resolve(),
      "write",
    );
    expect(r.queries).toEqual([
      { text: "begin transaction read write", values: [] },
      { text: db.SET_ACTOR_SQL, values: ["vendor", vendorId, "manager", "approved", ""] },
      { text: "commit", values: [] },
    ]);
    expect(contextOf({ kind: "staff", staffRole: "ops" })).toEqual(["staff", "", "", "", "ops"]);
    expect(contextOf({ kind: "system" })).toEqual(["system", "", "", "", ""]);
    expect(r.ended()).toBe(1);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.VENDOR_SQL);
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.vendor(uuidv7())),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("passes points longitude first and writes a service area as a closed WKT multipolygon", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await tx.candidates({
      point: { lat: 49.9, lng: -97.1 },
      kind: "product",
      at: new Date("2026-12-03T18:00:00.000Z"),
      pickupMaxM: 25_000,
      now: new Date("2026-12-03T12:00:00.000Z"),
    });
    expect(r.queries[0]?.values).toEqual([
      -97.1,
      49.9,
      "product",
      null,
      null,
      "2026-12-03T18:00:00.000Z",
      25_000,
      "2026-12-03T12:00:00.000Z",
    ]);
    expect(
      areaWkt([
        [
          { lat: 1, lng: 2 },
          { lat: 3, lng: 4 },
          { lat: 5, lng: 2 },
          { lat: 1, lng: 2 },
        ],
      ]),
    ).toBe("MULTIPOLYGON(((2 1, 4 3, 2 5, 2 1)))");
  });

  it("reads a service area back from GeoJSON, and a slot hold that loses reads as taken", async () => {
    const id = uuidv7();
    const r = recorder({
      [db.LOCATION_SQL]: [
        {
          id,
          vendor_id: id,
          line1: "1 A St",
          line2: null,
          city: "Winnipeg",
          province: "MB",
          postal_code: "R3C 1A1",
          lat: 49.9,
          lng: -97.1,
          timezone: "America/Winnipeg",
          pickup_enabled: true,
          delivery_enabled: false,
          self_delivery_enabled: false,
          delivery_radius_m: 0,
          service_area: JSON.stringify({
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [2, 1],
                  [4, 3],
                  [2, 5],
                  [2, 1],
                ],
              ],
            ],
          }),
          pickup_hold_minutes: 120,
          paused: false,
          paused_at: null,
          created_at: "2026-12-03T12:00:00Z",
        },
      ],
      [db.SLOT_FIND_SQL]: [
        {
          id,
          vendor_id: id,
          starts_at: "2026-12-03T18:00:00Z",
          ends_at: "2026-12-03T19:00:00Z",
          status: "held",
          booking_id: id,
          hold_expires_at: "2026-12-03T18:30:00Z",
        },
      ],
    });
    const tx = postgresTx(await r.connect());
    expect((await tx.location(id))?.serviceArea).toEqual([
      [
        { lat: 1, lng: 2 },
        { lat: 3, lng: 4 },
        { lat: 5, lng: 2 },
        { lat: 1, lng: 2 },
      ],
    ]);
    const now = new Date("2026-12-03T18:00:00Z");
    await expect(tx.holdSlot(id, now, now, id, now, now)).resolves.toBe("taken");
  });

  it("location, document and staff writes filter by the row's vendor id too", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    const vendorId = uuidv7();
    const at = new Date("2026-12-03T12:00:00Z");
    await tx.saveLocation({
      id: uuidv7(),
      vendorId,
      line1: "1 A St",
      city: "Winnipeg",
      province: "MB",
      postalCode: "R3C 1A1",
      timezone: "America/Winnipeg",
      pickupEnabled: true,
      deliveryEnabled: false,
      selfDeliveryEnabled: false,
      deliveryRadiusM: 0,
      pickupHoldMinutes: 120,
      paused: false,
      createdAt: at,
    });
    await tx.saveDocument({
      id: uuidv7(),
      vendorId,
      kind: "id",
      r2Key: "k",
      contentType: "application/pdf",
      sizeBytes: 1,
      status: "approved",
      createdAt: at,
    });
    await tx.saveStaff({
      id: uuidv7(),
      vendorId,
      authUserId: uuidv7(),
      role: "owner",
      locationIds: [],
      createdAt: at,
    });
    expect(r.queries.map((q) => [q.text, q.values.at(-1)])).toEqual([
      [db.LOCATION_SAVE_SQL, vendorId],
      [db.DOCUMENT_SAVE_SQL, vendorId],
      [db.STAFF_SAVE_SQL, vendorId],
    ]);
  });

  it("a key someone else holds is IDEMPOTENCY_KEY_REUSED; a malformed row is refused", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await expect(
      tx.putKeyed("setStatus", "key-12345678", undefined, {
        requestHash: "a".repeat(64),
        response: {},
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    const bad = recorder({ [db.VENDOR_SQL]: [{ id: "not-a-uuid" }] });
    await expect(postgresTx(await bad.connect()).vendor(uuidv7())).rejects.toThrow();
  });
});
