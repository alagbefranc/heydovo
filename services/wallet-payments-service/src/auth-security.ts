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
      // The wallet asks again under the same key to re-mint its own link: a refused re-key
      // (IDEMPOTENCY_KEY_REUSED: used, voided or expired there; or, after a lost write, a retry with
      // other bindings under the wallet's key) is LINK_EXPIRED, terminal for that key (D-152
      // amendment). Any other refusal or failure means no link: UNAVAILABLE.
      const out = await client
        .createSecureLink({ purpose: "pay_link", ...input }, { correlationId })
        .catch((error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code;
          throw refuse(code === "IDEMPOTENCY_KEY_REUSED" ? "LINK_EXPIRED" : "UNAVAILABLE");
        });
      return { url: out.url, expiresAt: new Date(out.expiresAt) };
    },
  };
}
