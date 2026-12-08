import { authSecurityMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";

import type { AuthSecurity } from "./deps";
import { hex } from "./lib/bytes";
import { refuse } from "./refuse";

/**
 * The refusals of a `vault` link the agent hears as they are (D-156 item 2, D-081 C13), and
 * IDEMPOTENCY_KEY_REUSED: the link the agent's key made has expired or been voided (or two first
 * calls with that key raced), so a retry under it never succeeds and the agent needs a new key.
 */
const VAULT_LINK_REFUSALS = new Set([
  "PIN_LOCKED",
  "PIN_RESET_REQUIRED",
  "NOT_FOUND",
  "RATE_LIMITED",
  "IDEMPOTENCY_KEY_REUSED",
]);

/**
 * auth-security's WalletApi over the AUTH_SECURITY binding (infra/bindings/allow-list.json), through
 * the packages/sdk client: inputs and outputs checked against the contract, a timeout, and no
 * retry beyond what the sdk allows for a write. Its own refusals pass through; anything else
 * (a timeout, a broken answer) is UNAVAILABLE, so nothing moves on a failure.
 */
export function authSecurityFrom(stub: RpcStub): AuthSecurity {
  const client = createRpcClient(authSecurityMethods, stub, {
    caller: "wallet-payments-service",
    methods: [
      "redeemApproval",
      "redeemStaffApprovals",
      "createSecureLink",
      "redeemVaultPass",
      "getVaultChangeState",
    ],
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
      // Tried once (`retry: "never"`, D-164 amended; order-booking's review M2): a re-mint re-keys
      // the link, so a timed-out first try landing after a retry was answered would kill the URL
      // just answered. A timeout or a broken connection is UNAVAILABLE (the outcome is unknown);
      // order-booking's mint lease waits it out before the next mint.
      const out = await client
        .createSecureLink({ purpose: "pay_link", ...input }, { correlationId, retry: "never" })
        .catch((error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code;
          throw refuse(code === "IDEMPOTENCY_KEY_REUSED" ? "LINK_EXPIRED" : "UNAVAILABLE");
        });
      return { url: out.url, expiresAt: new Date(out.expiresAt) };
    },
    async redeemVaultPass(input, correlationId) {
      await client.redeemVaultPass(input, { correlationId }).catch(passOn);
    },
    async vaultMayChange(input, correlationId) {
      // Any failure (a refusal, a timeout, a broken answer) is UNAVAILABLE: the card is neither
      // saved nor detached, and Stripe redelivers (D-156 item 12).
      const out = await client.getVaultChangeState(input, { correlationId }).catch(() => {
        throw refuse("UNAVAILABLE");
      });
      return out.mayChange;
    },
    async createVaultLink(input, correlationId) {
      // auth-security keys a link by its issuer and key: the user and the agent's key are hashed
      // into the wallet's own `vault:` space, so it can never meet a `paylink:` key, one person's
      // key never meets another's (no answer tells of someone else's link), and a retry with the
      // agent's key is auth-security's same link, re-keyed (the earlier URL dies).
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${input.userId.toLowerCase()}:${input.idempotencyKey}`),
      );
      const out = await client
        .createSecureLink(
          { purpose: "vault", userId: input.userId, idempotencyKey: `vault:${hex(digest)}` },
          { correlationId },
        )
        .catch((error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code;
          if (typeof code === "string" && VAULT_LINK_REFUSALS.has(code)) {
            throw refuse(
              code as
                | "PIN_LOCKED"
                | "PIN_RESET_REQUIRED"
                | "NOT_FOUND"
                | "RATE_LIMITED"
                | "IDEMPOTENCY_KEY_REUSED",
            );
          }
          throw refuse("UNAVAILABLE");
        });
      return { url: out.url, expiresAt: new Date(out.expiresAt) };
    },
  };
}
