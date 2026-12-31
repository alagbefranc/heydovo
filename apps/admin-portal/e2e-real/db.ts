import { execFileSync } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";

/**
 * Seeds on the real test database and the real Supabase Auth (global-setup.ts): the account through
 * Supabase Auth's admin API, as the owner makes one by hand; its authenticator and its staff record
 * as the image's superuser, in the shape scripts/staff-roles.py writes. All made up.
 */

export function sql(query: string): string {
  const container = process.env["E2E_REAL_DB_CONTAINER"];
  if (container === undefined) throw new Error("no test database");
  const psql = ["psql", "-U", "supabase_admin", "-d", "postgres", "-X", "-q", "-At"];
  return execFileSync("docker", ["exec", "-i", container, ...psql, "-v", "ON_ERROR_STOP=1"], {
    input: query,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

export type Role = "owner" | "support" | "finance" | "ops";

export interface Person {
  email: string;
  password: string;
  userId: string;
  /** The authenticator's base32 secret; undefined: none set up yet. */
  secret: string | undefined;
}

/** Supabase Auth's admin API, as its dashboard uses it. */
async function admin(method: string, path: string, body: object = {}): Promise<unknown> {
  const res = await fetch(`${process.env["E2E_REAL_AUTH_ADMIN"] ?? ""}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env["E2E_REAL_AUTH_TOKEN"] ?? ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} of a test account answered ${String(res.status)}`);
  return res.json();
}

/** "Ban user" in Supabase's dashboard. */
export const ban = (person: Person): Promise<unknown> =>
  admin("PUT", `/admin/users/${person.userId}`, { ban_duration: "24h" });
export const removeAccount = (person: Person): Promise<unknown> =>
  admin("DELETE", `/admin/users/${person.userId}`);

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export async function seedPerson({
  role = "owner",
  hasAuthenticator = true,
  storeId,
}: {
  /** Undefined through `null`: an account with no staff record. */
  role?: Role | null;
  hasAuthenticator?: boolean;
  /** The account is a store's owner. */
  storeId?: string;
} = {}): Promise<Person> {
  const email = `staff-${randomBytes(4).toString("hex")}@example.com`;
  const password = randomBytes(18).toString("base64url");
  const made = await admin("POST", "/admin/users", {
    ...{ email, password, email_confirm: true },
    ...(storeId === undefined
      ? {}
      : { app_metadata: { vendor_ids: [storeId], vendor_role: "owner" } }),
  });
  const userId = (made as { id: string }).id;
  const secret = hasAuthenticator
    ? Array.from({ length: 32 }, () => BASE32[randomInt(32)]).join("")
    : undefined;
  if (secret !== undefined) {
    sql(`insert into auth.mfa_factors
           (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
         values ('${randomUUID()}', '${userId}', 'Authenticator', 'totp', 'verified', now(), now(),
           '${secret}');`);
  }
  if (role !== null) {
    sql(`insert into authsec.staff_roles (auth_user_id, role, email)
         values ('${userId}', '${role}', '${email}');`);
  }
  return { email, password, userId, secret };
}

/** How many sessions Supabase Auth has for the person: 0 once every one has ended. */
export const liveSessions = (person: Person): number =>
  Number(sql(`select count(*) from auth.sessions where user_id = '${person.userId}'`));

/** Whether auth-security-service has ever let this session in. */
export const wasLetIn = (sessionId: string): boolean =>
  sql(`select count(*) from authsec.staff_session_seen where session_id = '${sessionId}'`) === "1";
