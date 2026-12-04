import { DurableObject } from "cloudflare:workers";

import { Config } from "./config";
import { checkEnv } from "./lib/env";
import { sealingKey, tokenKeeper } from "./token-cache";
import type { CachedToken, TokenSource } from "./token-cache";
import { requestToken } from "./uber-direct";

/**
 * UBER_TOKEN (D-127): the one Durable Object (named "uber-direct") that keeps Uber Direct's OAuth
 * token for every isolate of this Worker and alone asks Uber for a new one, one request at a time
 * (src/token-cache.ts). Needs the three Uber secrets and UBER_DIRECT_TOKEN_KEY; without them it
 * refuses, and the adapter answers `not_sent` (nothing reached Uber). Never logs the token.
 */
export class UberTokenObject extends DurableObject<Env> {
  #keeper: TokenSource | undefined;

  async token(refused?: string): Promise<CachedToken> {
    this.#keeper ??= this.#build();
    return this.#keeper.token(refused);
  }

  #build(): TokenSource {
    const config = checkEnv(Config, this.env as unknown as Record<string, unknown>);
    const clientId = config.UBER_DIRECT_CLIENT_ID;
    const clientSecret = config.UBER_DIRECT_CLIENT_SECRET;
    const customerId = config.UBER_DIRECT_CUSTOMER_ID;
    const tokenKey = config.UBER_DIRECT_TOKEN_KEY;
    if (
      clientId === undefined ||
      clientSecret === undefined ||
      customerId === undefined ||
      tokenKey === undefined
    ) {
      throw new Error("Uber Direct is not configured");
    }
    const send = (url: string, init: RequestInit, timeoutMs: number) =>
      fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    return tokenKeeper({
      storage: this.ctx.storage,
      key: sealingKey(tokenKey),
      scope: `${customerId}:${clientId}`,
      mint: () => requestToken(send, { clientId, clientSecret }, Date.now),
    });
  }
}
