import { USER_MESSAGING_ENTRYPOINT, userServiceMethods } from "@heydovo/contracts";
import { createRpcClient, RpcError } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { ErasureTarget } from "./privacy";

/**
 * user-service's `getErasureTarget` through its MessagingErasureApi entrypoint, which only this
 * Worker binds (D-119 item 2, infra/bindings/allow-list.json), with the packages/sdk client: the
 * answer is checked against packages/contracts, so a number that is not E.164 never gets here. The
 * client asks up to three times, 3 seconds each, when user-service does not answer. NOT_FOUND is
 * "no open delete request"; everything else throws, a missing binding included (UNAVAILABLE).
 */
export function userServiceErasureTarget(binding: RpcStub): ErasureTarget {
  const client = createRpcClient(userServiceMethods, binding, {
    caller: "messaging-gateway",
    methods: USER_MESSAGING_ENTRYPOINT.methods,
  });
  return {
    async get(userId, correlationId) {
      try {
        return await client.getErasureTarget({ userId }, { correlationId });
      } catch (error) {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return "not_found";
        throw error;
      }
    },
  };
}
