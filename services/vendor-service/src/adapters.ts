import { ERASE_COPIES } from "@heydovo/contracts";

import type { DocsStorage, Membership } from "./deps";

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

/** What r2-backup's DocsCopiesApi entrypoint exposes (packages/contracts ERASE_COPIES). */
export interface DocsCopies {
  eraseCopies(input: unknown): Promise<unknown>;
}

/** The R2 `docs` bucket's originals and r2-backup's copies (D-061). */
export function r2Docs(bucket: R2Bucket, copies: DocsCopies): DocsStorage {
  return {
    async deleteOriginals(keys) {
      for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
    },
    async eraseCopies(keys, idempotencyKey) {
      const input = ERASE_COPIES.input.parse({ keys, idempotencyKey });
      ERASE_COPIES.output.parse(await copies.eraseCopies(input));
    },
  };
}
