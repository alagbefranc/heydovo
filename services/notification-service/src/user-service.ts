import { userServiceMethods } from "@heydovo/contracts";
import { createRpcClient, RpcError } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { AddressBook } from "./deps";

/**
 * user-service's `getSecurityEmail` through its NotificationEmailApi entrypoint, which only this
 * Worker binds (D-096 item 8, infra/bindings/allow-list.json), with the packages/sdk client: the
 * input and the answer are checked against packages/contracts on the way. NOT_FOUND is "no such
 * address"; every other failure throws (the caller answers UNAVAILABLE). The address is never
 * logged or kept (src/security-email.ts).
 */
export function userServiceAddressBook(binding: RpcStub): AddressBook {
  const client = createRpcClient(userServiceMethods, binding, {
    caller: "notification-service",
    methods: ["getSecurityEmail"],
  });
  return {
    async get(request, correlationId) {
      try {
        return (await client.getSecurityEmail(request, { correlationId })).email;
      } catch (error) {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
        throw error;
      }
    },
  };
}
