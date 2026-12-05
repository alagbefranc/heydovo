import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";

/**
 * Seeds and reads for e2e-real, on the real test database (global-setup.ts), as the image's
 * superuser: a user as user-service stores one, and a link as auth-security stores one (only the
 * token's SHA-256, src/secure-links.ts). Every value is made up.
 */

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

export function seedUser(language: "en" | "fr" = "en", firstName = "Ada"): string {
  const id = randomUUID();
  // A made-up number (area code 555 is not assigned), random enough that two never collide.
  const phone = `+1555${String(randomInt(10_000_000)).padStart(7, "0")}`;
  sql(`insert into users.users (id, phone_e164, first_name, language, status, onboarding_step,
         phone_verified_at, pin_set_at, email_saved_at, verified_at)
       values ('${id}', '${phone}', '${firstName}', '${language}', 'active', 'ACTIVE', now(), now(), now(), now());`);
  return id;
}

export interface Link {
  id: string;
  token: string;
}

export function seedLink(
  userId: string,
  purpose: string,
  { expiresInMin = 30, used = false }: { expiresInMin?: number; used?: boolean } = {},
): Link {
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  const id = randomUUID();
  const created =
    expiresInMin > 0 ? "now()" : `now() - interval '${String(1 - expiresInMin)} minutes'`;
  sql(`insert into authsec.secure_links (id, token_hash, user_id, purpose, created_at, expires_at, used_at)
       values ('${id}', '${hash}', '${userId}', '${purpose}', ${created},
         now() + interval '${String(expiresInMin)} minutes', ${used ? "now()" : "null"});`);
  return { id, token };
}
