import { authSecurityMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { AuthSecurity } from "./deps";
import { refuse } from "./refuse";

/**
 * auth-security's WalletApi over the AUTH_SECURITY binding (infra/bindings/allow-list.json), through
 * the packages/sdk client: inputs and outputs checked against the contract, a timeout, and no
 * retry beyond what the sdk allows for a write. Its own refusals pass through; anything else
 * (a timeout, a broken answer) is UNAVAILABLE, so nothing moves on a failure.
 */
export function authSecurityFrom(stub: RpcStub): AuthSecurity {
  const client = createRpcClient(authSecurityMethods, stub, {
    caller: "wallet-payments-service",
    methods: ["redeemApproval", "redeemStaffApprovals", "createSecureLink"],
  });
  const passOn = (error: unknown): never => {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "APPROVAL_INVALID" || code === "STAFF_APPROVAL_REQUIRED") throw refuse(code);
    throw refuse("UNAVAILABLE");
  };
  return {
    async redeemApproval(input, correlationId) {
      await client.redeemApproval(input, { correlationId }).catch(passOn);
    },
    async redeemStaffApprovals(input, correlationId) {
      await client.redeemStaffApprovals(input, { correlationId }).catch(passOn);
    },
    async createPayLink(input, correlationId) {
      // Any refusal (a frozen account is not one for pay_link, §18) means no link: UNAVAILABLE.
      const out = await client
        .createSecureLink({ purpose: "pay_link", ...input }, { correlationId })
        .catch(() => {
          throw refuse("UNAVAILABLE");
        });
      return { url: out.url, expiresAt: new Date(out.expiresAt) };
    },
  };
}
