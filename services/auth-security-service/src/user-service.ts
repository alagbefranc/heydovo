import { userServiceMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { EmailStore } from "./email-store";
import type { Logger } from "./lib/logger";
import type { PhoneHolderSource } from "./otp";
import { invariant } from "./refuse";
import type { UserProfileSource } from "./sources";

/**
 * The secure page's first name and language (and the phone, for the weak-PIN rule), from user-service `getById` (this service is on its
 * caller table) through the packages/sdk client: input and output checked against the contract,
 * a timeout, retries as the sdk allows for a read. Any failure is "no profile": the page's
 * greeting is display only and never decides access (src/links.ts).
 */
export function userProfilesFrom(stub: RpcStub): UserProfileSource {
  const client = createRpcClient(userServiceMethods, stub, {
    caller: "auth-security-service",
    methods: ["getById"],
  });
  return {
    async get(userId, correlationId) {
      try {
        const profile = await client.getById({ userId }, { correlationId });
        return {
          locale: profile.language,
          firstName: profile.firstName,
          phoneE164: profile.phoneE164,
        };
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Who holds a number (D-106), from user-service `getByPhone`. NOT_FOUND is "nobody"; any other
 * failure is UNAVAILABLE, before the code is consumed.
 */
export function phoneHoldersFrom(stub: RpcStub): PhoneHolderSource {
  const client = createRpcClient(userServiceMethods, stub, {
    caller: "auth-security-service",
    methods: ["getByPhone"],
  });
  return {
    async get(phoneE164, correlationId) {
      try {
        const user = await client.getByPhone({ phoneE164 }, { correlationId });
        return { userId: user.userId, suspended: user.status === "suspended" };
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "NOT_FOUND") return undefined;
        // Never "nobody" on a failure: the code is not consumed, the page tries again.
        throw invariant("UNAVAILABLE", "phone holder lookup failed");
      }
    },
  };
}

/** What user-service's private `saveEmailAddress` receives (packages/contracts, D-095 item 1). */
export interface EmailAddressMessage {
  userId: string;
  /** The email factor the address is for (D-096 item 7). */
  pendingId: string;
  email: string;
  idempotencyKey: string;
}

/**
 * A person's address in user-service: `save` keeps it as pending (a confirmed address keeps working,
 * D-096 item 7), `confirm` swaps it in once its confirm link is used. Each throws when nothing was
 * changed; neither logs the address.
 */
export interface EmailAddressSink {
  save(message: EmailAddressMessage, correlationId: string): Promise<void>;
  confirm(
    message: { userId: string; pendingId: string; idempotencyKey: string },
    correlationId: string,
  ): Promise<void>;
  /**
   * user-service drops addresses no longer counted: every one when the email factor is removed
   * (D-099 item 5), or the one saved under `emailId` (D-100 item 2).
   */
  remove(
    message: { userId: string; emailId?: string; idempotencyKey: string },
    correlationId: string,
  ): Promise<void>;
}

/**
 * Tells user-service to drop the addresses of these email factors (D-100 item 2: a superseded one,
 * or a confirmed replacement a freeze, undo or cancel cancelled), and removes each here only once
 * that succeeded. Never rejects: a failure is logged for staff (no address, no hash) and keeps the
 * email, so the next emailed code retries it.
 */
export async function dropAddresses(
  sink: EmailAddressSink | undefined,
  emails: Pick<EmailStore, "removeDropped"> | undefined,
  log: Logger,
  userId: string,
  emailIds: readonly string[],
  correlationId: string,
): Promise<void> {
  for (const emailId of emailIds) {
    try {
      if (sink === undefined || emails === undefined) throw new Error("not configured");
      await sink.remove(
        { userId, emailId, idempotencyKey: `email-remove:${emailId}` },
        correlationId,
      );
      await emails.removeDropped(emailId);
    } catch (error) {
      log.error("email_remove_failed", { error: error instanceof Error ? error.name : "unknown" });
    }
  }
}

/**
 * user-service's `saveEmailAddress`, `confirmEmailAddress` and `removeEmailAddress` on the `AuthSecurityProfileApi` entrypoint only this service
 * binds (D-095 item 1, infra/bindings/allow-list.json), through the packages/sdk client: checked
 * against the contract, a timeout, the address never in an error (it is `sensitive`). Any failure
 * throws: the address was not saved, so no factor is recorded for it.
 */
export function emailAddressesFrom(stub: RpcStub): EmailAddressSink {
  const client = createRpcClient(userServiceMethods, stub, {
    caller: "auth-security-service",
    methods: ["saveEmailAddress", "confirmEmailAddress", "removeEmailAddress"],
  });
  return {
    async save(message, correlationId) {
      await client.saveEmailAddress(message, { correlationId });
    },
    async confirm(message, correlationId) {
      await client.confirmEmailAddress(message, { correlationId });
    },
    async remove(message, correlationId) {
      await client.removeEmailAddress(message, { correlationId });
    },
  };
}
