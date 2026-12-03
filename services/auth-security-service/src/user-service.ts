import { userServiceMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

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
}

/**
 * user-service's `saveEmailAddress` and `confirmEmailAddress` on the `AuthSecurityProfileApi` entrypoint only this service
 * binds (D-095 item 1, infra/bindings/allow-list.json), through the packages/sdk client: checked
 * against the contract, a timeout, the address never in an error (it is `sensitive`). Any failure
 * throws: the address was not saved, so no factor is recorded for it.
 */
export function emailAddressesFrom(stub: RpcStub): EmailAddressSink {
  const client = createRpcClient(userServiceMethods, stub, {
    caller: "auth-security-service",
    methods: ["saveEmailAddress", "confirmEmailAddress"],
  });
  return {
    async save(message, correlationId) {
      await client.saveEmailAddress(message, { correlationId });
    },
    async confirm(message, correlationId) {
      await client.confirmEmailAddress(message, { correlationId });
    },
  };
}
