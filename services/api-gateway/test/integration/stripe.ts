/**
 * Stripe's test mode as the customer's browser (Stripe.js confirming a SetupIntent with one of
 * Stripe's documented test PaymentMethods) and Stripe itself (its events, signed as Stripe signs
 * them with the endpoint secret the test gives the wallet) would reach it. Copied from
 * services/wallet-payments-service/test/integration/support.ts. The key goes only into the
 * Authorization header; an error names the method, path and status, never the key or Stripe's
 * message.
 */

export interface StripeApi {
  get(path: string): Promise<Record<string, unknown>>;
  post(path: string, form: Record<string, string>): Promise<Record<string, unknown>>;
  del(path: string): Promise<Record<string, unknown>>;
}

export function stripeApi(key: string): StripeApi {
  async function call(
    method: string,
    path: string,
    form?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      "stripe-version": "2025-09-30.clover",
    };
    if (form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
    const response = await fetch(`https://api.stripe.com${path}`, {
      method,
      headers,
      ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
      // Never followed: a redirect is not 200, so it fails below.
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
    get: (path) => call("GET", path),
    post: (path, form) => call("POST", path, form),
    del: (path) => call("DELETE", path),
  };
}

/** Polls Stripe's events until one of `type` names `match`; Stripe writes them within seconds. */
export async function stripeEvent(
  api: StripeApi,
  type: string,
  match: (object: Record<string, unknown>) => boolean,
  since: number,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 30; i++) {
    const page = await api.get(
      `/v1/events?type=${type}&limit=50&created[gte]=${String(Math.floor(since / 1000) - 5)}`,
    );
    const found = (page["data"] as Record<string, unknown>[]).find((e) =>
      match((e["data"] as { object: Record<string, unknown> }).object),
    );
    if (found !== undefined) return found;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`no ${type} event from Stripe within a minute`);
}

/** Stripe's `Stripe-Signature` header for `body`: HMAC-SHA256 of `<t>.<body>` with the secret. */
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
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${String(t)},v1=${hex}`;
}
