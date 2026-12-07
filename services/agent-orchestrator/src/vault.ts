import { userServiceEvents } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

/**
 * The Vault in the conversation (D-156 item 2; D-158 items 1 and 2), behind `VAULT_ENABLED`:
 * - "show my Vault" (`show_vault`, src/tools.ts): the wallet's `AgentApi.createVaultLink` mints the
 *   `vault` link at auth-security and our code texts it (`vault.link`); the model gets a status;
 * - the offer right after sign-up (`user.verified` → `VAULT_OFFERED`, src/conversation.ts), dormant
 *   until user-service accepts that step (step 8);
 * - the saved card on a summary ("Visa •••• 4242", D-134), masked for the consent classifier.
 */

/**
 * The wallet's refusals of `createVaultLink` the model can explain (prompt rule 18). Anything else
 * is the turn's failure; IDEMPOTENCY_KEY_REUSED (the link under this key expired or was voided) is
 * asked again under a new key by the tool itself.
 */
const VAULT_LINK_REFUSALS: Readonly<Record<string, string>> = {
  PIN_LOCKED: "pin_locked",
  PIN_RESET_REQUIRED: "pin_reset_required",
  RATE_LIMITED: "too_many_links",
  NOT_FOUND: "no_pin",
};

export function vaultLinkRefusal(code: string): string | undefined {
  return Object.hasOwn(VAULT_LINK_REFUSALS, code) ? VAULT_LINK_REFUSALS[code] : undefined;
}

/**
 * A summary with its card's last four digits hidden, for the consent classifier (a model): it
 * needs to see what is paid how, not the digits, which also back support's identity check
 * (D-156 item 8's reading). The summary texted to the customer keeps them.
 */
export function maskCard(text: string): string {
  return text.replace(/(••••\s?)\d{4}/g, "$1****");
}

export interface VerifiedEvent {
  id: string;
  correlationId: string;
  occurredAt: string;
  userId: string;
}

/** `user.verified` checked against its contract; undefined for any other type. */
export function parseVerified(body: unknown): VerifiedEvent | { invalid: string[] } | undefined {
  if ((body as { type?: unknown } | null)?.type !== "user.verified") return undefined;
  const parsed = parseEvent(userServiceEvents["user.verified"] as never, body);
  if (!parsed.ok) return { invalid: parsed.fields };
  const event = parsed.event as unknown as {
    id: string;
    correlationId: string;
    occurredAt: string;
    data: { userId: string };
  };
  return {
    id: event.id,
    correlationId: event.correlationId,
    occurredAt: event.occurredAt,
    userId: event.data.userId,
  };
}
