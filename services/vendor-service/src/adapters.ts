import { EmailAddress, ERASE_COPIES } from "@heydovo/contracts";
import { z } from "zod";

import type { AuthDirectory, DocsStorage, Membership } from "./deps";

/**
 * The providers behind `Deps`: Supabase Auth's admin API for a vendor owner's `app_metadata`, and
 * R2 plus r2-backup for vendor documents. Neither logs a key, a URL with a secret, or a response.
 */

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Writes `app_metadata { vendor_ids, vendor_role }` with the server-side key (docs/AUTH.md §3),
 * never `user_metadata`. 10 seconds at most; any answer but 2xx throws (UNAVAILABLE), with only
 * the status in the error.
 */
export function supabaseMembership(options: {
  url: string;
  secretKey: string;
  fetch: Fetch;
}): Membership {
  return {
    async write(authUserId, membership) {
      if (!/^[0-9a-f-]{36}$/i.test(authUserId)) throw new Error("not an auth user id");
      const response = await options.fetch(
        `${options.url.replace(/\/$/, "")}/auth/v1/admin/users/${authUserId}`,
        {
          method: "PUT",
          headers: {
            apikey: options.secretKey,
            authorization: `Bearer ${options.secretKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            app_metadata: { vendor_ids: membership.vendorIds, vendor_role: membership.vendorRole },
          }),
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        },
      );
      await response.body?.cancel();
      if (!response.ok) throw new Error(`membership write answered ${String(response.status)}`);
    },
  };
}

/**
 * Reads a person's sign-in email from Supabase Auth's admin API with the server-side key (D-128
 * item 5): the address only once confirmed (`email_confirmed_at`), so an unverified or pending
 * address is never given to Stripe. 10 seconds at most; 404 is no such account (undefined), any
 * other answer but 2xx throws (UNAVAILABLE) with only the status in the error. Never logs the
 * address.
 */
export function supabaseDirectory(options: {
  url: string;
  secretKey: string;
  fetch: Fetch;
}): AuthDirectory {
  return {
    async verifiedEmail(authUserId) {
      if (!/^[0-9a-f-]{36}$/i.test(authUserId)) throw new Error("not an auth user id");
      const response = await options.fetch(
        `${options.url.replace(/\/$/, "")}/auth/v1/admin/users/${authUserId}`,
        {
          method: "GET",
          headers: { apikey: options.secretKey, authorization: `Bearer ${options.secretKey}` },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`user read answered ${String(response.status)}`);
      }
      const user = AuthUser.parse(await response.json());
      if (user.id !== authUserId) throw new Error("user read answered another account");
      if (user.email_confirmed_at === null) return undefined;
      // An address Supabase took but the contract's shape refuses (one address, no list) is no
      // usable contact: NOT_FOUND, never passed on.
      const email = EmailAddress.safeParse(user.email);
      return email.success ? email.data : undefined;
    },
  };
}

/** The fields of Supabase Auth's user object this service reads. */
const AuthUser = z.object({
  id: z.string(),
  email: z
    .union([EmailAddress, z.literal("")])
    .optional()
    .default(""),
  email_confirmed_at: z.string().nullable().optional().default(null),
});

/** What r2-backup's DocsCopiesApi entrypoint exposes (packages/contracts ERASE_COPIES). */
export interface DocsCopies {
  eraseCopies(input: unknown): Promise<unknown>;
}

/** The R2 `docs` bucket's originals and r2-backup's copies (D-061). */
export function r2Docs(bucket: R2Bucket, copies: DocsCopies): DocsStorage {
  return {
    async put(key, bytes, file) {
      // No file name, no custom metadata: only the type, which getDocumentFile reads from the row.
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: file.contentType },
        sha256: file.sha256,
      });
    },
    async get(key) {
      const object = await bucket.get(key);
      return object === null ? undefined : new Uint8Array(await object.arrayBuffer());
    },
    async deleteOriginals(keys) {
      for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
    },
    async eraseCopies(keys, idempotencyKey) {
      const input = ERASE_COPIES.input.parse({ keys, idempotencyKey });
      ERASE_COPIES.output.parse(await copies.eraseCopies(input));
    },
  };
}
