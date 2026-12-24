import { ERROR_CODES, messagingGatewayMethods, RpcMeta } from "@heydovo/contracts";

import { AppError } from "./lib/errors";

/**
 * shortcut: `readMenuPage` (packages/contracts, catalogue-quotes-service only; the owner,
 * 2026-12-23) is in the contract and not built (CLAUDE.md). The input is still checked, then it
 * answers UNAVAILABLE. It is given no config, store or sender, so it can reach nothing: no
 * provider, no database, no log.
 */
export function menuRpc(input: unknown, meta: unknown): Promise<never> {
  const valid =
    RpcMeta.safeParse(meta).success &&
    messagingGatewayMethods.readMenuPage.input.safeParse(input).success;
  const code = valid ? "UNAVAILABLE" : "VALIDATION_FAILED";
  return Promise.reject(
    new AppError(code, ERROR_CODES[code], valid ? "Unavailable" : "Invalid request"),
  );
}
