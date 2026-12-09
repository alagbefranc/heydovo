import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * D-197: a new application's owner membership leaves vendor-service. `apply` on this Worker's real
 * `VendorPortalApi` (real Postgres as `svc_vendor_app`, Supabase Auth itself for `app_metadata`)
 * writes `vendor.applied` and `vendor.updated` (the owner, `staff`) to the outbox, and the outbox
 * publisher sends both on its private lane to auth-security (a real Miniflare queue, as wrangler.jsonc binds
 * it), read back by a sink Worker. No fake on either side.
 */

const setup: Integration = inject("integration");

type Stub = Record<string, ((input: unknown, meta: unknown) => Promise<unknown>) | undefined>;
const stubs = exports as unknown as Record<string, Stub>;
const bindings = env as unknown as { INBOX: Fetcher; SUPABASE_SECRET_KEY: string };

interface Envelope {
  id: string;
  type: string;
  data: Record<string, unknown>;
}
const inbox = async () => await (await bindings.INBOX.fetch("http://inbox/")).json<Envelope[]>();

/** A Supabase sign-in, through the Worker's own outbound path (Supabase's gateway, as configured). */
async function signIn(): Promise<string> {
  const res = await fetch("https://auth.supabase.test/auth/v1/admin/users", {
    method: "POST",
    headers: {
      apikey: bindings.SUPABASE_SECRET_KEY,
      authorization: `Bearer ${bindings.SUPABASE_SECRET_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email: `applicant-${uuidv7().slice(-12)}@example.com`,
      email_confirm: true,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json<{ id: string }>()).id;
}

describe.skipIf(setup.skip !== undefined)(
  `apply publishes the owner's membership${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("vendor.applied and vendor.updated (the owner) reach auth-security on vendor-service's lane, once each", async () => {
      const authUserId = await signIn();
      const apply = stubs["VendorPortalApi"]?.["apply"];
      if (apply === undefined) throw new Error("no VendorPortalApi.apply");
      const answer = (await apply(
        {
          authUserId,
          kind: "product",
          legalName: "Inbox Foods Inc.",
          displayName: "Inbox Foods",
          categories: ["groceries"],
          location: {
            address: {
              line1: "7 Main St",
              city: "Winnipeg",
              province: "MB",
              postalCode: "R3C 1A7",
              country: "CA",
            },
            timezone: "America/Winnipeg",
          },
          idempotencyKey: `it-${uuidv7()}`,
        },
        { correlationId: uuidv7() },
      )) as { vendorId: string; ownerStaffId: string };

      const mine = async () =>
        (await inbox()).filter((e) => e.data["vendorId"] === answer.vendorId);
      for (let i = 0; i < 100 && (await mine()).length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // A late duplicate would show up as a third entry.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const got = await mine();
      expect(got.map((e) => e.type).sort()).toEqual(["vendor.applied", "vendor.updated"]);
      expect(got.find((e) => e.type === "vendor.updated")?.data).toEqual({
        vendorId: answer.vendorId,
        kind: "product",
        status: "applied",
        changedFields: ["staff"],
        staff: [
          {
            staffId: answer.ownerStaffId,
            authUserId,
            role: "owner",
            active: true,
            phoneVerified: false,
          },
        ],
      });
    });
  },
);
