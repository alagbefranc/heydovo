import { Client } from "pg";

import { hex } from "../../src/lib/bytes";

/**
 * What the integration tests do beside the wallet's own code:
 * - `stripeApi`: Stripe's test-mode API as the customer's browser (Stripe.js confirming a
 *   SetupIntent with one of Stripe's documented test PaymentMethods) and Stripe's dashboard would
 *   reach it, to set up and check what the wallet did. The key goes only into the Authorization
 *   header; an error names the method, path and status, never the key or Stripe's message.
 * - `seedDb`: the test-only superuser connection, for what no wallet method creates (a redeemable
 *   PIN approval, staff approvals and their roles in auth-security's tables, a Connect account the
 *   test made) and for reading what the tests assert.
 * - `signed`: a Stripe event signed as Stripe signs it, with the endpoint secret the test gives
 *   the wallet (the webhook's verification is the wallet's own, unchanged).
 */

export interface StripeApi {
  get(path: string, account?: string): Promise<Record<string, unknown>>;
  post(path: string, form: Record<string, string>): Promise<Record<string, unknown>>;
  del(path: string): Promise<Record<string, unknown>>;
}

export function stripeApi(key: string): StripeApi {
  async function call(
    method: string,
    path: string,
    form?: Record<string, string>,
    account?: string,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      "stripe-version": "2025-09-30.clover",
    };
    if (account !== undefined) headers["stripe-account"] = account;
    if (form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
    const response = await fetch(`https://api.stripe.com${path}`, {
      method,
      headers,
      ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
      // Never followed (as the wallet's adapter): a redirect is not 200, so it fails below.
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.json<Record<string, unknown>>();
    if (response.status !== 200) {
      const code = (body["error"] as { code?: unknown } | undefined)?.code;
      throw new Error(
        `Stripe ${method} ${path.split("?")[0] ?? ""}: ${String(response.status)} ${String(code)}`,
      );
    }
    return body;
  }
  return {
    get: (path, account) => call("GET", path, undefined, account),
    post: (path, form) => call("POST", path, form),
    del: (path) => call("DELETE", path),
  };
}

/** Polls Stripe's events until one of `type` names `match`; Stripe writes them within seconds. */
export async function stripeEvent(
  api: StripeApi,
  type: string,
  match: (object: Record<string, unknown>) => boolean,
  options: { account?: string; since: number },
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 30; i++) {
    const page = await api.get(
      `/v1/events?type=${type}&limit=50&created[gte]=${String(Math.floor(options.since / 1000) - 5)}`,
      options.account,
    );
    const found = (page["data"] as Record<string, unknown>[]).find((e) =>
      match((e["data"] as { object: Record<string, unknown> }).object),
    );
    if (found !== undefined) return found;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`no ${type} event from Stripe within a minute`);
}

export async function signed(body: string, secret: string): Promise<string> {
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${String(t)}.${body}`),
  );
  return `t=${String(t)},v1=${hex(mac)}`;
}

export async function seedDb(connectionString: string) {
  const client = new Client({ connectionString });
  // pg-cloudflare reports the socket closing after end() as an error event.
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** A 22-character approval id, as auth-security makes them (128 random bits, base64url). */
export function newApprovalId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** A 43-character Vault pass, as auth-security's `verifyVaultPin` makes them (32 random bytes). */
export function newVaultPass(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
