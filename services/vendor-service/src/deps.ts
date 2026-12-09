import type { Envelope, EventDef, Settings } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, Store, Tx } from "./store";

/** A short-lived presigned R2 PUT URL for one document (D-061: the private `docs` bucket). */
export interface UploadSigner {
  sign(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
    ttlSeconds: number;
  }): Promise<string>;
}

/**
 * auth-security's one-time codes for a staff phone (`startOtp` / `verifyOtp`, purpose
 * `vendor_staff_phone`). `verify` throws the contract's refusal (OTP_INCORRECT, OTP_EXPIRED) as an
 * AppError; anything else it throws is UNAVAILABLE.
 */
export interface PhoneOtp {
  start(
    phoneE164: string,
    idempotencyKey: string,
  ): Promise<{ challengeId: string; expiresAt: string }>;
  verify(challengeId: string, code: string): Promise<void>;
}

/** Writes a person's vendor membership to Supabase `app_metadata` (docs/AUTH.md §3). */
export interface Membership {
  write(authUserId: string, membership: { vendorIds: string[]; vendorRole: string }): Promise<void>;
}

/** A person's sign-in email from Supabase Auth, only once confirmed (D-128 item 5). */
export interface AuthDirectory {
  /** Undefined when the account has no email or it is not confirmed; throws when unreachable. */
  verifiedEmail(authUserId: string): Promise<string | undefined>;
}

/** The private R2 `docs` bucket's originals, and r2-backup's copies of them (D-061). */
export interface DocsStorage {
  /** Stores one file (D-194); R2 checks the bytes against `sha256` (hex) and refuses a mismatch. */
  put(key: string, bytes: Uint8Array, file: { contentType: string; sha256: string }): Promise<void>;
  /** The file's bytes, or undefined when there is no object under the key. */
  get(key: string): Promise<Uint8Array | undefined>;
  deleteOriginals(keys: string[]): Promise<void>;
  eraseCopies(keys: string[], idempotencyKey: string): Promise<void>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  settings: () => Promise<Settings>;
  signer: UploadSigner;
  otp: PhoneOtp;
  /** Undefined without the Supabase config: `apply` then answers UNAVAILABLE before any write. */
  membership: Membership | undefined;
  /** Undefined without the Supabase config: `getPayoutContact` then answers UNAVAILABLE. */
  directory: AuthDirectory | undefined;
  docs: DocsStorage;
}

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not available yet`));

/**
 * shortcut: stand-ins that fail closed until their owner question is answered (docs/PENDING.md,
 * step 9): presigned uploads need R2 S3 credentials that docs/ENV.md does not list yet, and the
 * staff-phone codes need an auth-security entrypoint for vendor-service on the binding allow-list.
 * Until then getUploadUrl, getApplicationUploadUrl and the staff-phone methods answer UNAVAILABLE.
 */
export const noSigner: UploadSigner = { sign: notYet("the upload signer") };
export const noOtp: PhoneOtp = {
  start: notYet("staff phone codes"),
  verify: notYet("staff phone codes"),
};

/** Writes an event to the outbox in the transaction that made the change. */
export async function emit<Type extends string, Data extends z.ZodType>(
  tx: Tx,
  now: () => number,
  def: EventDef<Type, Data>,
  event: {
    data: z.input<Data>;
    actor: Envelope["actor"];
    correlationId: string;
    idempotencyKey: string;
  },
): Promise<void> {
  await tx.writeEvent(buildEnvelope(def, event, now));
}

/** SHA-256 of the input without its key, keys sorted, so a retry is recognised field for field. */
export async function requestHash(input: Record<string, unknown>): Promise<string> {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => key !== "idempotencyKey")
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, inner]) => [key, canonical(inner)]),
      );
    }
    return value;
  };
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(input)));
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/**
 * A keyed write (golden rule 9): a retry with the same key and the same input answers what the
 * first answered, and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED.
 * `prepare` runs outside any transaction (a provider call) only when the key is new; `work` runs
 * in the transaction that records the answer, under a lock on the key. `lookup`: the actor that
 * reads an earlier answer, when the writing actor cannot see it yet (apply's new vendor).
 */
export async function keyedWrite<P, T>(
  deps: Pick<Deps, "store">,
  options: {
    actor: Actor;
    lookup?: Actor;
    method: string;
    input: Record<string, unknown> & { idempotencyKey: string };
    vendorId: string | undefined | ((response: T) => string);
    prepare?: () => Promise<P>;
    work: (tx: Tx, prepared: P) => Promise<T>;
  },
): Promise<T> {
  const { actor, method, input, vendorId } = options;
  const hash = await requestHash(input);
  const replay = (prior: { requestHash: string; response: unknown } | undefined) => {
    if (prior === undefined) return undefined;
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    return { response: prior.response as T };
  };
  const first = replay(
    await deps.store.tx(options.lookup ?? actor, (tx) => tx.keyed(method, input.idempotencyKey)),
  );
  if (first !== undefined) return first.response;
  const prepared = (options.prepare === undefined ? undefined : await options.prepare()) as P;
  return deps.store.tx(
    actor,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const again = replay(await tx.keyed(method, input.idempotencyKey));
      if (again !== undefined) return again.response;
      const response = await options.work(tx, prepared);
      const owner = typeof vendorId === "function" ? vendorId(response) : vendorId;
      await tx.putKeyed(method, input.idempotencyKey, owner, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}
