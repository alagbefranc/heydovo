import { messagingGatewayMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import { OtpNotSent } from "./otp";
import type { OtpSender } from "./otp";

/**
 * messaging-gateway's `sendOneTimeCode` (packages/contracts, D-142 item 1), on the
 * `AuthSecurityCodeApi` entrypoint only this service binds (`MESSAGING_CODE_ENTRYPOINT`,
 * infra/bindings/allow-list.json). Through the packages/sdk client: input and output checked
 * against the contract, a timeout, the code never logged (it is `sensitive`). Only `{status:
 * "sent"}` is sent: a refusal (`send_unknown` included), an error or a reply that never arrives
 * throws, and startOtp ends the challenge. The key is the challenge id, unique per code.
 */
export function otpSenderFrom(stub: RpcStub, timeoutMs?: number): OtpSender {
  const client = createRpcClient(messagingGatewayMethods, stub, {
    caller: "auth-security-service",
    methods: ["sendOneTimeCode"],
    ...(timeoutMs === undefined ? {} : { timeoutMs: { write: timeoutMs } }),
  });
  return {
    ready: true,
    async send(message, correlationId) {
      const out = await client.sendOneTimeCode(
        {
          phoneE164: message.toE164,
          code: message.code,
          purpose: message.purpose,
          locale: message.locale,
          idempotencyKey: message.idempotencyKey,
        },
        { correlationId },
      );
      // The contract's reason only: never the code or the number.
      if (out.status !== "sent") throw new OtpNotSent(out.reason);
    },
  };
}
