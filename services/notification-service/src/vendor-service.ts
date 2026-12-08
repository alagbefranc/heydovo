import { vendorServiceMethods } from "@heydovo/contracts";
import { createRpcClient, RpcError } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { AlertRecipients } from "./deps";

/**
 * vendor-service's `getAlertRecipients` (§17, D-059) through its NotificationApi entrypoint, with
 * the packages/sdk client: the input and the answer are checked against packages/contracts on the
 * way. NOT_FOUND (no such location, or a closed vendor) is nobody to alert, and retrying would not
 * change it; every other failure throws, so the event is retried.
 */
export function vendorAlertRecipients(binding: RpcStub): AlertRecipients {
  const client = createRpcClient(vendorServiceMethods, binding, {
    caller: "notification-service",
    methods: ["getAlertRecipients"],
  });
  return {
    async list(locationId, kind, correlationId) {
      try {
        return (await client.getAlertRecipients({ locationId, kind }, { correlationId })).items;
      } catch (error) {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return [];
        throw error;
      }
    },
  };
}
