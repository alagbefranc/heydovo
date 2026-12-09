import { execFileSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";

import type { Person } from "./stack";

/**
 * Seeds for e2e-real, on the real test database and the real Supabase Auth (global-setup.ts):
 * a sign-in made through GoTrue's admin API (as vendor-service's integration suite makes them),
 * its authenticator factor and the store rows as the image's superuser (no service method creates
 * an approved store or a verified factor without staff and the person's phone), and the two rows
 * auth-security keeps from vendor-service's events (staff index, status cache). Every value is
 * made up, on the reserved example domain.
 */

export function uuidv7(): string {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function sql(query: string): string {
  const container = process.env["E2E_REAL_DB_CONTAINER"];
  if (container === undefined) throw new Error("no test database");
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-X",
      "-q",
      "-At",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    { input: query, encoding: "utf8", stdio: "pipe" },
  ).trim();
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const base32Secret = () => Array.from({ length: 32 }, () => BASE32[randomInt(32)]).join("");

export interface SeedOptions {
  storeName?: string;
  status?: "approved" | "under_review" | "paused" | "applied";
  /** False: the person has no authenticator (only an AAL1 sign-in is possible). */
  factor?: boolean;
  /** The store's kind and one category (which portal it gets, src/lib/setup.ts). */
  kind?: "product" | "service";
  category?: string;
  /**
   * An applicant whose token does not carry the store yet (D-023): the store and its owner row,
   * but no `vendor_ids` on the sign-in and no staff index row, so only the applicant routes work.
   */
  applicant?: boolean;
}

export async function seedVendorPerson({
  storeName = "Corner Market",
  status = "approved",
  factor = true,
  kind = "product",
  category = "groceries",
  applicant = false,
}: SeedOptions = {}): Promise<Person> {
  const admin = process.env["E2E_REAL_AUTH_ADMIN"];
  const token = process.env["E2E_REAL_AUTH_TOKEN"];
  if (admin === undefined || token === undefined) throw new Error("no Supabase Auth");
  const vendorId = uuidv7();
  const email = `owner-${randomBytes(4).toString("hex")}@example.com`;
  const password = randomBytes(18).toString("base64url");
  const res = await fetch(`${admin}/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      ...(applicant ? {} : { app_metadata: { vendor_ids: [vendorId], vendor_role: "owner" } }),
    }),
  });
  if (!res.ok)
    throw new Error(`creating a test sign-in answered ${String(res.status)} ${await res.text()}`);
  const userId = ((await res.json()) as { id: string }).id;
  const secret = factor ? base32Secret() : undefined;
  const staffId = uuidv7();
  const locationId = uuidv7();
  const name = storeName.replace(/'/g, "''");
  sql(`
    insert into vendors.vendors (id, kind, legal_name, display_name, status, status_reason, closed_at)
      values ('${vendorId}', '${kind}', '${name} Inc.', '${name}', '${status}',
              ${status === "paused" ? "'review'" : "null"}, null);
    insert into vendors.vendor_categories (vendor_id, category) values ('${vendorId}', '${category}');
    insert into vendors.vendor_locations (id, vendor_id, line1, line2, city, province, postal_code,
      geom, timezone, pickup_enabled, delivery_enabled, delivery_radius_m)
      values ('${locationId}', '${vendorId}', '1 Main St', null, 'Winnipeg', 'MB', 'R3C 1A1',
              'SRID=4326;POINT(-97.1384 49.9041)', 'America/Winnipeg', true, true, 8000);
    insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role, location_ids)
      values ('${staffId}', '${vendorId}', '${userId}', 'owner', '{}');
    ${
      applicant
        ? ""
        : `insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role, location_ids)
             values ('${userId}', '${vendorId}', '${staffId}', 'owner', '{}');`
    }
    insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
      values ('${vendorId}', '${status}', now(), '${uuidv7()}');
    ${
      secret === undefined
        ? ""
        : `insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
             values ('${uuidv7()}', '${userId}', 'Authenticator', 'totp', 'verified', now(), now(), '${secret}');`
    }
  `);
  return { email, password, secret, userId, vendorId };
}

/**
 * An applicant (D-023): a verified email and an authenticator, and no store yet, so the gateway
 * takes the session only on the three sign-up routes (apply, getApplication, the upload link).
 */
export async function seedApplicant(): Promise<Person> {
  const admin = process.env["E2E_REAL_AUTH_ADMIN"];
  const token = process.env["E2E_REAL_AUTH_TOKEN"];
  if (admin === undefined || token === undefined) throw new Error("no Supabase Auth");
  const email = `applicant-${randomBytes(4).toString("hex")}@example.com`;
  const password = randomBytes(18).toString("base64url");
  const res = await fetch(`${admin}/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!res.ok)
    throw new Error(`creating a test sign-in answered ${String(res.status)} ${await res.text()}`);
  const userId = ((await res.json()) as { id: string }).id;
  const secret = base32Secret();
  sql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
         values ('${uuidv7()}', '${userId}', 'Authenticator', 'totp', 'verified', now(), now(), '${secret}');`);
  return { email, password, secret, userId, vendorId: "" };
}
