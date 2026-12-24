import { reviewsDisputesEvents, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";

import { r2Docs } from "../../src/adapters";
import { hyperdriveConnect, postgresStore } from "../../src/db";
import { noOtp, noSigner } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { phoneRegistry } from "../../src/system";
import type { Integration } from "./global-setup";

/**
 * Two requests at the same instant (D-244), for real: this Worker's own entrypoints on a real
 * Postgres with every migration, as `svc_vendor_app` under RLS, and Supabase Auth itself. The two
 * truly meet: a transaction of the test's own (INSPECT_DB, a superuser) holds a lock both need until
 * Postgres shows both waiting, so each has made every check it makes before the other's change is
 * there to see. One person's two first applications make one store, whatever their keys and wherever
 * the write of the sign-in fails; a renewed licence and the night job, two reviews, and a legal hold
 * placed during the retention run each leave the right record.
 */

const setup: Integration = inject("integration");
const bindings = env as unknown as Env & {
  INSPECT_DB: Hyperdrive;
  INBOX: Fetcher;
  SUPABASE_GATE: Fetcher;
  SUPABASE_SECRET_KEY: string;
};

type Stub = Record<string, ((input: unknown, meta: unknown) => Promise<unknown>) | undefined>;
const stubs = exports as unknown as Record<string, Stub>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no ${entrypoint}.${method}`);
  return await fn(input, { correlationId: uuidv7() });
}
const key = () => `it-${uuidv7()}`;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function superuser(): Promise<Client> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  return client;
}
async function inspect<Row = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const client = await superuser();
  try {
    return (await client.query(text, values)).rows as Row[];
  } finally {
    await client.end();
  }
}

/**
 * Starts the calls while a transaction of the test's own holds what `text` locks, lets go once two
 * of this service's connections wait for a lock, and answers how each call ended: its value, or its
 * refusal's code.
 */
async function meeting(
  text: string,
  values: unknown[],
  start: () => Promise<unknown>[],
): Promise<unknown[]> {
  const client = await superuser();
  try {
    await client.query("begin");
    await client.query(text, values);
    const calls = Promise.allSettled(start());
    await vi.waitFor(
      async () => {
        const [row] = await inspect<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where usename = 'svc_vendor_app' and wait_event_type = 'Lock'`,
        );
        expect(row?.n).toBeGreaterThanOrEqual(2);
      },
      { timeout: 4_000, interval: 50 },
    );
    await client.query("rollback");
    return (await calls).map((c) =>
      c.status === "fulfilled" ? c.value : (c.reason as { code?: unknown }).code,
    );
  } finally {
    await client.end();
  }
}

/** Supabase's admin API, through the Worker's own outbound path (its gateway, as configured). */
const admin = (path: string, init: { method: string; body?: string }) =>
  fetch(`https://auth.supabase.test/auth/v1/admin/users${path}`, {
    ...init,
    headers: {
      apikey: bindings.SUPABASE_SECRET_KEY,
      authorization: `Bearer ${bindings.SUPABASE_SECRET_KEY}`,
      "content-type": "application/json",
    },
  });
async function signIn(): Promise<string> {
  const res = await admin("", {
    method: "POST",
    body: JSON.stringify({
      email: `applicant-${uuidv7().slice(-12)}@example.com`,
      email_confirm: true,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json<{ id: string }>()).id;
}
/** The store the person's sign-in carries (`app_metadata`), as Supabase Auth has it. */
async function membershipOf(authUserId: string): Promise<unknown> {
  const res = await admin(`/${authUserId}`, { method: "GET" });
  const { vendor_ids, vendor_role } = (await res.json<{ app_metadata: Record<string, unknown> }>())
    .app_metadata;
  return { vendor_ids, vendor_role };
}
/** Supabase's gateway: refuses the next writes of one sign-in (503), or holds and lets go one. */
async function gate(authUserId: string, order: { refuse?: number; hold?: boolean } = {}) {
  const res = await bindings.SUPABASE_GATE.fetch("http://gate/", {
    method: "POST",
    body: JSON.stringify({ authUserId, ...order }),
  });
  return res.json<{ arrived: boolean }>();
}

interface Applied {
  vendorId: string;
  ownerStaffId: string;
  status: string;
}
const application = (authUserId: string, displayName = "First Foods") => ({
  authUserId,
  kind: "product",
  legalName: "First Foods Inc.",
  displayName,
  categories: ["groceries"],
  location: {
    address: {
      line1: "11 Main St",
      city: "Winnipeg",
      province: "MB",
      postalCode: "R3C 1B1",
      country: "CA",
    },
    timezone: "America/Winnipeg",
  },
  idempotencyKey: key(),
});
const apply = (input: ReturnType<typeof application>) =>
  call("VendorPortalApi", "apply", input) as Promise<Applied>;
/** Each apply has read what it reads first and waits to write (a read is not held up). */
const applyTogether = (...inputs: ReturnType<typeof application>[]) =>
  meeting("lock table vendors.vendors in share mode", [], () => inputs.map(apply));
const storesOf = async (authUserId: string) =>
  (
    await inspect<{ vendor_id: string }>(
      "select vendor_id from vendors.vendor_staff where auth_user_id = $1",
      [authUserId],
    )
  ).map((row) => row.vendor_id);
const owns = (vendorId: string | undefined) => ({ vendor_ids: [vendorId], vendor_role: "owner" });

describe.skipIf(setup.skip !== undefined)(
  `two at the same instant, real Worker, Postgres and Supabase Auth${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    describe("one person's first application, sent twice", () => {
      it("with the same key: one store, and both get the same answer", async () => {
        const authUserId = await signIn();
        const input = application(authUserId);
        const [first, second] = await applyTogether(input, input);
        const stores = await storesOf(authUserId);
        expect(stores).toHaveLength(1);
        expect(first).toMatchObject({ vendorId: stores[0], status: "applied" });
        expect(second).toEqual(first);
        expect(await membershipOf(authUserId)).toEqual(owns(stores[0]));

        // Told once: one new owner reaches auth-security (a late second would be there by now).
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        const sent = await (
          await bindings.INBOX.fetch("http://inbox/")
        ).json<{ type: string; data: { vendorId: string } }[]>();
        expect(
          sent
            .filter((e) => e.data.vendorId === stores[0])
            .map((e) => e.type)
            .sort(),
        ).toEqual(["vendor.applied", "vendor.updated"]);
      });

      it("with two keys: one store; the other request is told it is there and finds it", async () => {
        const authUserId = await signIn();
        const outcomes = await applyTogether(
          application(authUserId, "Tab One"),
          application(authUserId, "Tab Two"),
        );
        const stores = await storesOf(authUserId);
        expect(stores).toHaveLength(1);
        expect(outcomes).toContainEqual(expect.objectContaining({ vendorId: stores[0] }));
        expect(outcomes).toContain("APPLICATION_OPEN");
        expect(await call("VendorPortalApi", "getApplication", { authUserId })).toMatchObject({
          vendorId: stores[0],
          status: "applied",
        });
        expect(await membershipOf(authUserId)).toEqual(owns(stores[0]));
      });

      it("two people at once each get their own store", async () => {
        const [one, two] = [await signIn(), await signIn()];
        const outcomes = await applyTogether(application(one), application(two));
        const stores = [...(await storesOf(one)), ...(await storesOf(two))];
        expect(new Set(stores).size).toBe(2);
        expect(outcomes.map((o) => (o as Applied).vendorId)).toEqual(stores);
      });

      it("with the same key, the sign-in's write failing once: one store, and the other request finishes it", async () => {
        const authUserId = await signIn();
        await gate(authUserId, { refuse: 1 });
        const input = application(authUserId);
        const outcomes = await applyTogether(input, input);
        const stores = await storesOf(authUserId);
        expect(stores).toHaveLength(1);
        expect(outcomes).toContainEqual(expect.objectContaining({ vendorId: stores[0] }));
        expect(outcomes).toContain("UNAVAILABLE");
        expect(await membershipOf(authUserId)).toEqual(owns(stores[0]));
      });

      it("with two keys, the sign-in's write failing for both: one store, and a retry finishes it", async () => {
        const authUserId = await signIn();
        await gate(authUserId, { refuse: 2 });
        const inputs = [application(authUserId, "Tab One"), application(authUserId, "Tab Two")];
        // Neither is told "already there" while the sign-in cannot reach the store.
        expect(await applyTogether(...inputs)).toEqual(["UNAVAILABLE", "UNAVAILABLE"]);
        const stores = await storesOf(authUserId);
        expect(stores).toHaveLength(1);
        expect(await membershipOf(authUserId)).toEqual({});
        const again = await Promise.allSettled(inputs.map(apply));
        expect(again.map((a) => a.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(await storesOf(authUserId)).toEqual(stores);
        expect(await membershipOf(authUserId)).toEqual(owns(stores[0]));
      });

      it("a new visit after the sign-in's write failed finishes it before it answers APPLICATION_OPEN", async () => {
        const authUserId = await signIn();
        await gate(authUserId, { refuse: 1 });
        await expect(apply(application(authUserId))).rejects.toMatchObject({ code: "UNAVAILABLE" });
        // The page was reloaded: another key.
        await expect(apply(application(authUserId))).rejects.toMatchObject({
          code: "APPLICATION_OPEN",
        });
        const stores = await storesOf(authUserId);
        expect(stores).toHaveLength(1);
        expect(await membershipOf(authUserId)).toEqual(owns(stores[0]));
      });

      it("a slow retry for a store rejected meanwhile does not take the sign-in back from the new one", async () => {
        const authUserId = await signIn();
        const input = application(authUserId, "First Try");
        const first = await apply(input);
        await gate(authUserId, { hold: true });
        const retry = apply(input);
        const arrived = async () => {
          expect(await gate(authUserId)).toEqual({ arrived: true });
        };
        await vi.waitFor(arrived, { timeout: 5_000, interval: 50 });
        await call("AdminApi", "setStatus", {
          vendorId: first.vendorId,
          status: "rejected",
          reason: "not a match",
          actor: { kind: "staff", id: uuidv7(), role: "ops", via: "admin_portal" },
          idempotencyKey: key(),
        });
        const second = await apply(application(authUserId, "Second Try"));
        await gate(authUserId, { hold: false });
        expect(await retry).toEqual(first);
        expect(await membershipOf(authUserId)).toEqual(owns(second.vendorId));
      });
    });

    it("once it writes as the new store's person, the database refuses another store or status", async () => {
      const store = postgresStore(hyperdriveConnect(env.HYPERDRIVE));
      const [own, other] = [uuidv7(), uuidv7()];
      const insert = (id: string, status: "applied" | "approved") =>
        store.tx(
          { kind: "system" },
          async (tx) => {
            await tx.actAs({ kind: "vendor", vendorId: own, role: "owner", status: "applied" });
            await tx.insertVendor({
              id,
              kind: "product",
              legalName: "First Foods Inc.",
              displayName: "First Foods",
              status,
              ratingCount: 0,
              legalHold: false,
              createdAt: new Date(),
            });
          },
          "write",
        );
      await expect(insert(other, "applied")).rejects.toThrow(/row-level security/);
      await expect(insert(own, "approved")).rejects.toThrow(/row-level security/);
      await insert(own, "applied");
      expect(
        await inspect("select id, status from vendors.vendors where id = any($1::uuid[])", [
          [own, other],
        ]),
      ).toEqual([{ id: own, status: "applied" }]);
    });

    it("one slot, two bookings: one holds it, the other is told it is taken", async () => {
      if (setup.skip !== undefined) return;
      const vendorId = setup.ids.tradeVendorId;
      const slotId = uuidv7();
      const startsAt = new Date(Date.parse(setup.ids.slotStartsAt) + 40 * 86_400_000).toISOString();
      const endsAt = new Date(Date.parse(startsAt) + 3_600_000).toISOString();
      await inspect(
        "insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at) values ($1, $2, $3, $4)",
        [slotId, vendorId, startsAt, endsAt],
      );
      const hold = (bookingId: string) =>
        call("OrderBookingApi", "holdSlot", {
          vendorId,
          startsAt,
          endsAt,
          bookingId,
          idempotencyKey: key(),
        });
      const bookings = [uuidv7(), uuidv7()];
      const outcomes = await meeting(
        "select 1 from vendors.calendar_slots where id = $1 for update",
        [slotId],
        () => bookings.map(hold),
      );
      const [slot] = await inspect<{ booking_id: string }>(
        "select booking_id from vendors.calendar_slots where id = $1",
        [slotId],
      );
      const winner = bookings.indexOf(slot?.booking_id ?? "");
      expect(outcomes[winner]).toMatchObject({ slotId });
      expect(outcomes[1 - winner]).toBe("SLOT_TAKEN");
    });

    it("staff approve a renewed licence while the night job expires the old one: the trade stays on", async () => {
      const [vendorId, renewal] = [uuidv7(), uuidv7()];
      await inspect(
        `with v as (insert into vendors.vendors (id, kind, legal_name, display_name, status)
            values ($1, 'service', 'Renewed Plumbing Inc.', 'Renewed Plumbing', 'approved') returning id),
          c as (insert into vendors.vendor_categories (vendor_id, category) select id, 'plumbing' from v)
        insert into vendors.vendor_documents (id, vendor_id, kind, r2_key, content_type, size_bytes,
            expires_at, status)
          select d.id, v.id, d.kind, 'vendors/' || v.id || '/documents/' || d.id, 'application/pdf',
            10, d.expires_at::date, d.status
          from v, (values ($2::uuid, 'insurance_liability', $5, 'approved'),
            ($3::uuid, 'licence_plumbing', $6, 'approved'),
            ($4::uuid, 'licence_plumbing', $5, 'pending')) as d (id, kind, expires_at, status)`,
        [vendorId, uuidv7(), uuidv7(), renewal, day(400), day(-1)],
      );
      // Both end by writing their event: each has read the licences by then.
      const outcomes = await meeting("lock table vendors.outbox in share mode", [], () => [
        call("AdminApi", "reviewDocument", {
          documentId: renewal,
          decision: "approved",
          actor: { kind: "staff", id: uuidv7(), role: "ops", via: "admin_portal" },
          idempotencyKey: key(),
        }),
        worker.scheduled({ cron: "30 8 * * *" } as never, env),
      ]);
      expect(outcomes[0]).toMatchObject({ status: "approved" });
      expect(
        await inspect(
          "select status from vendors.vendor_documents where vendor_id = $1 order by expires_at, status",
          [vendorId],
        ),
      ).toEqual([{ status: "expired" }, { status: "approved" }, { status: "approved" }]);
      expect(
        await inspect("select paused_at from vendors.vendor_categories where vendor_id = $1", [
          vendorId,
        ]),
      ).toEqual([{ paused_at: null }]);
    });

    it("two reviews of one store: both count", async () => {
      const vendorId = uuidv7();
      await inspect(
        `insert into vendors.vendors (id, kind, legal_name, display_name, status)
          values ($1, 'product', 'Reviewed Inc.', 'Reviewed', 'approved')`,
        [vendorId],
      );
      const deliver = (rating: number) =>
        worker.queue(
          {
            queue: "heydovo-local-vendor-service",
            messages: [
              {
                id: uuidv7(),
                timestamp: new Date(),
                body: buildEnvelope(
                  reviewsDisputesEvents["review.created"],
                  {
                    data: {
                      reviewId: uuidv7(),
                      vendorId,
                      refType: "order",
                      refId: uuidv7(),
                      rating,
                      status: "published",
                    },
                    actor: { kind: "system" },
                    correlationId: uuidv7(),
                    idempotencyKey: key(),
                  },
                  () => Date.now(),
                ),
                attempts: 1,
                ack: () => undefined,
                retry: () => undefined,
              },
            ],
          } as never,
          env,
        );
      await meeting(
        "select 1 from vendors.vendors where id = $1 for no key update",
        [vendorId],
        () => [deliver(5), deliver(2)],
      );
      expect(
        await inspect("select rating_count, rating_avg from vendors.vendors where id = $1", [
          vendorId,
        ]),
      ).toEqual([{ rating_count: 2, rating_avg: "3.50" }]);
    });

    it("a legal hold placed while the retention run works keeps that store's files", async () => {
      // Both closed 13 months ago and listed by the run, the first one first.
      const stores = [uuidv7(), uuidv7()];
      const keyOf = (vendorId: string | undefined) =>
        `vendors/${String(vendorId)}/documents/${String(vendorId)}`;
      for (const [i, vendorId] of stores.entries()) {
        await inspect(
          `with v as (insert into vendors.vendors (id, kind, legal_name, display_name, status, closed_at)
              values ($1, 'product', 'Left Inc.', 'Left', 'closed', now() - make_interval(days => $2))
              returning id)
          insert into vendors.vendor_documents (id, vendor_id, kind, r2_key, content_type, size_bytes,
              status) select id, id, 'id', $3, 'application/pdf', 4, 'approved' from v`,
          [vendorId, 400 - i, keyOf(vendorId)],
        );
        await env.DOCS_BUCKET.put(keyOf(vendorId), "%PDF");
      }
      // The Worker's own handlers on the same database and bucket. r2-backup does not run in these
      // tests: its answer for the first store is the moment the hold on the second is placed.
      const store = postgresStore(hyperdriveConnect(env.HYPERDRIVE));
      const handlers = createHandlers({
        store,
        now: () => Date.now(),
        logger: (correlationId) => createLogger({ service: "vendor-service", correlationId }),
        settings: () => Promise.resolve(SETTINGS_DEFAULTS),
        signer: noSigner,
        otp: noOtp,
        membership: undefined,
        directory: undefined,
        docs: {
          ...r2Docs(env.DOCS_BUCKET, { eraseCopies: () => Promise.reject(new Error("unused")) }),
          eraseCopies: async (keys) => {
            if (keys.includes(keyOf(stores[0]))) {
              await inspect("update vendors.vendors set legal_hold = true where id = $1", [
                stores[1],
              ]);
            }
          },
        },
        phones: phoneRegistry({ store }),
      });
      await handlers.runDaily(uuidv7());
      expect(await env.DOCS_BUCKET.head(keyOf(stores[0]))).toBeNull();
      expect(await env.DOCS_BUCKET.head(keyOf(stores[1]))).not.toBeNull();
      expect(
        await inspect(
          "select vendor_id from vendors.vendor_documents where vendor_id = any($1::uuid[])",
          [stores],
        ),
      ).toEqual([{ vendor_id: stores[1] }]);
    });
  },
);
