import { notificationMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { EmailCodeSender } from "./email-codes";
import type { EmailConfirmSender } from "./setup-email";

/**
 * notification-service's private method for an emailed code (packages/contracts
 * `sendSecurityCode`, D-094 item 4), on the `AuthSecurityEmailApi` entrypoint only this service
 * binds (infra/bindings/allow-list.json). Through the packages/sdk client: input and output checked
 * against the contract, a timeout, the code never logged (it is `sensitive`). Any failure throws:
 * the code was not sent (src/email-codes.ts ends it).
 */
export function emailCodeSenderFrom(stub: RpcStub): EmailCodeSender {
  const client = createRpcClient(notificationMethods, stub, {
    caller: "auth-security-service",
    methods: ["sendSecurityCode"],
  });
  return {
    async send(message, correlationId) {
      await client.sendSecurityCode(message, { correlationId });
    },
  };
}

/**
 * notification-service's private `sendEmailConfirm` (D-096 item 1), on the same entrypoint: the
 * confirm link to the pending address, checked against the contract (the link is `sensitive`,
 * never logged). Any failure throws: the link was not sent (src/setup-email.ts logs it).
 */
export function emailConfirmSenderFrom(stub: RpcStub): EmailConfirmSender {
  const client = createRpcClient(notificationMethods, stub, {
    caller: "auth-security-service",
    methods: ["sendEmailConfirm"],
  });
  return {
    async send(message, correlationId) {
      await client.sendEmailConfirm(message, { correlationId });
    },
  };
}
