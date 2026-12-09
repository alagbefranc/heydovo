import { vendorServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * D-197 on real Workers, a real queue and real Postgres: vendor-service's events, sent on this
 * service's inbox as vendor-service's TO_AUTH_SECURITY producer sends them (a Miniflare queue,
 * consumed by this service's real Worker as wrangler.jsonc binds it), fill `vendor_status_cache`
 * and `vendor_staff_index` as `svc_auth_app` under RLS. A replay changes nothing, an older event
 * never overwrites a newer one, a rejected or closed vendor keeps no index row, and a staff change
 * that ends a membership removes it. INSPECT_DB (superuser) reads the rows.
 */

const setup: Integration = inject("integration");

interface ItEnv {
  INBOX: Queue;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as ItEnv;

async function sql<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/** Waits until every event id is recorded as processed (queues deliver in batches). */
async function processed(ids: string[]): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const rows = await sql<{ n: string }>(
      "select count(*) as n from authsec.processed_events where event_id = any($1::uuid[])",
      [ids],
    );
    if (Number(rows[0]?.n) === ids.length) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the events were not processed");
}

const members = (vendorId: string) =>
  sql<{ auth_user_id: string; staff_id: string; role: string }>(
    "select auth_user_id, staff_id, role from authsec.vendor_staff_index where vendor_id = $1 order by staff_id",
    [vendorId],
  );
const statusOf = async (vendorId: string) =>
  (
    await sql<{ status: string }>(
      "select status from authsec.vendor_status_cache where vendor_id = $1",
      [vendorId],
    )
  )[0]?.status;

type Role = "owner" | "manager" | "staff";
const at = (offsetMs: number) => () => Date.now() + offsetMs;
const common = () => ({ correlationId: uuidv7(), idempotencyKey: `it:${uuidv7()}` });
const applied = (vendorId: string, ownerStaffId: string, when = at(0)) =>
  buildEnvelope(
    vendorServiceEvents["vendor.applied"],
    {
      ...common(),
      actor: { kind: "vendor", id: ownerStaffId, via: "portal" },
      data: { vendorId, kind: "product", status: "applied" },
    },
    when,
  );
const staffEvent = (
  vendorId: string,
  staff: { staffId: string; authUserId: string; role: Role; active: boolean }[],
  when = at(0),
  status: "applied" | "approved" = "applied",
) =>
  buildEnvelope(
    vendorServiceEvents["vendor.updated"],
    {
      ...common(),
      actor: { kind: "vendor", id: staff[0]?.staffId, via: "portal" },
      data: {
        vendorId,
        kind: "product",
        status,
        changedFields: ["staff"],
        staff: staff.map((s) => ({ ...s, phoneVerified: false })),
      },
    },
    when,
  );
const statusChanged = (
  vendorId: string,
  status: "rejected" | "approved" | "closed",
  previous: "applied" | "approved",
  when = at(0),
) =>
  buildEnvelope(
    vendorServiceEvents["vendor.status_changed"],
    {
      ...common(),
      actor: { kind: "staff", id: uuidv7(), via: "admin_portal" },
      data: { vendorId, kind: "product", status, previous },
    },
    when,
  );

describe.skipIf(setup.skip !== undefined)(
  `vendor-service's events fill the staff index${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("a new application's owner is indexed as owner of that one store; a replay changes nothing", async () => {
      const vendorId = uuidv7();
      const ownerStaffId = uuidv7();
      const authUserId = crypto.randomUUID();
      const a = applied(vendorId, ownerStaffId);
      const u = staffEvent(vendorId, [
        { staffId: ownerStaffId, authUserId, role: "owner", active: true },
      ]);
      await bindings.INBOX.sendBatch([{ body: a }, { body: u }]);
      await processed([a.id, u.id]);
      expect(await statusOf(vendorId)).toBe("applied");
      expect(await members(vendorId)).toEqual([
        { auth_user_id: authUserId, staff_id: ownerStaffId, role: "owner" },
      ]);
      expect(
        await sql("select vendor_id from authsec.vendor_staff_index where auth_user_id = $1", [
          authUserId,
        ]),
      ).toEqual([{ vendor_id: vendorId }]);

      // Redelivered: still one row, one record of the event.
      await bindings.INBOX.send(u);
      await bindings.INBOX.send(a);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await members(vendorId)).toHaveLength(1);
      expect(
        await sql("select event_id from authsec.processed_events where event_id = $1", [u.id]),
      ).toHaveLength(1);
    });

    it("an older staff event never overwrites a newer one; an inactive member is removed", async () => {
      const vendorId = uuidv7();
      const staffId = uuidv7();
      const authUserId = crypto.randomUUID();
      const newer = staffEvent(
        vendorId,
        [{ staffId, authUserId, role: "staff", active: true }],
        at(-1_000),
      );
      const older = staffEvent(
        vendorId,
        [{ staffId, authUserId, role: "owner", active: true }],
        at(-60_000),
      );
      await bindings.INBOX.send(newer);
      await processed([newer.id]);
      await bindings.INBOX.send(older);
      await processed([older.id]);
      expect((await members(vendorId)).map((m) => m.role)).toEqual(["staff"]);
      // A staff event states the vendor's status too: never an index row without one.
      expect(await statusOf(vendorId)).toBe("applied");

      const gone = staffEvent(vendorId, [{ staffId, authUserId, role: "staff", active: false }]);
      await bindings.INBOX.send(gone);
      await processed([gone.id]);
      expect(await members(vendorId)).toEqual([]);
    });

    it("a rejected application removes the link, and a staff event after it writes none", async () => {
      const vendorId = uuidv7();
      const ownerStaffId = uuidv7();
      const authUserId = crypto.randomUUID();
      const a = applied(vendorId, ownerStaffId, at(-5_000));
      const u = staffEvent(
        vendorId,
        [{ staffId: ownerStaffId, authUserId, role: "owner", active: true }],
        at(-5_000),
      );
      await bindings.INBOX.sendBatch([{ body: a }, { body: u }]);
      await processed([a.id, u.id]);
      expect(await members(vendorId)).toHaveLength(1);

      const rejected = statusChanged(vendorId, "rejected", "applied", at(-2_000));
      await bindings.INBOX.send(rejected);
      await processed([rejected.id]);
      expect(await statusOf(vendorId)).toBe("rejected");
      expect(await members(vendorId)).toEqual([]);

      // A later staff event (or a late one) for a rejected vendor writes no row.
      const late = staffEvent(vendorId, [
        { staffId: ownerStaffId, authUserId, role: "owner", active: true },
      ]);
      await bindings.INBOX.send(late);
      await processed([late.id]);
      expect(await members(vendorId)).toEqual([]);
    });

    it("a staff event's status never overwrites a cached one (it may have been read before a status change)", async () => {
      const vendorId = uuidv7();
      const ownerStaffId = uuidv7();
      const authUserId = crypto.randomUUID();
      const a = applied(vendorId, ownerStaffId, at(-5_000));
      await bindings.INBOX.send(a);
      await processed([a.id]);
      const approved = statusChanged(vendorId, "approved", "applied", at(-2_000));
      await bindings.INBOX.send(approved);
      await processed([approved.id]);

      // Newer, but its status was read before the approval committed.
      const stale = staffEvent(
        vendorId,
        [{ staffId: ownerStaffId, authUserId, role: "owner", active: true }],
        at(0),
        "applied",
      );
      await bindings.INBOX.send(stale);
      await processed([stale.id]);
      expect(await statusOf(vendorId)).toBe("approved");
      expect(await members(vendorId)).toHaveLength(1);
    });
  },
);
