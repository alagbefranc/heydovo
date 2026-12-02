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
