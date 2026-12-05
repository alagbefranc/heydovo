import { readFileSync } from "node:fs";

/**
 * Stripe for the flow tests: only the owner's test account, in test mode (D-126, as
 * wallet-payments-service's own test/integration/global-setup.ts). The key comes from this
 * process's environment only, TEST_STRIPE_SECRET_KEY (CI) or TEST_STRIPE_KEY_FILE (a file of
 * `NAME=value` lines with STRIPE_SECRET_KEY, locally). No key: the Stripe tests are skipped and
 * say so; a key that is not a test secret key fails the run. Never printed.
 *
 * The wallet Worker accepts only a restricted key (`rk_test_`, its src/config.ts), and the test
 * key is a secret one (`sk_test_`): the Worker runs with a made-up `rk_test_` key and its calls to
 * api.stripe.com pass through `stripeOutbound`, which puts the test key on them, after checking
 * once that Stripe answers `livemode: false` for it and names the owner's test account. Every
 * answer that carries `livemode` must say false; nothing but api.stripe.com over https is let out.
 */
export const TEST_ACCOUNT = "acct_1UiDqELPeZc9Td8x";

export function stripeTestKey(env: Record<string, string | undefined>): string | undefined {
  let key = env["TEST_STRIPE_SECRET_KEY"];
  const file = env["TEST_STRIPE_KEY_FILE"];
  if ((key === undefined || key === "") && file !== undefined && file !== "") {
    key = readFileSync(file, "utf8")
      .split("\n")
      .find((l) => l.startsWith("STRIPE_SECRET_KEY="))
      ?.slice("STRIPE_SECRET_KEY=".length)
      .trim();
  }
  if (key === undefined || key === "") return undefined;
  if (!/^sk_test_[A-Za-z0-9]{10,250}$/.test(key)) {
    throw new Error("Stripe key refused: not a test secret key (sk_test_)");
  }
  return key;
}

export function stripeOutbound(key: string): (request: Request) => Promise<Response> {
  const auth = { authorization: `Bearer ${key}` };
  let checked: Promise<void> | undefined;
  const check = async () => {
    const get = async (path: string) => {
      const r = await fetch(`https://api.stripe.com${path}`, { headers: auth, redirect: "manual" });
      if (r.status !== 200) throw new Error(`Stripe answered ${String(r.status)} to GET ${path}`);
      return await r.json<Record<string, unknown>>();
    };
    if ((await get("/v1/balance"))["livemode"] !== false) throw new Error("not test mode");
    if ((await get("/v1/account"))["id"] !== TEST_ACCOUNT) throw new Error("not the test account");
  };
  return async (request) => {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.hostname !== "api.stripe.com") {
      return new Response("outbound blocked in tests", { status: 599 });
    }
    checked ??= check();
    await checked;
    const headers = new Headers(request.headers);
    headers.set("authorization", auth.authorization);
    headers.delete("content-length");
    const response = await fetch(url, {
      method: request.method,
      headers,
      body: request.method === "GET" ? null : await request.text(),
      redirect: "manual",
    });
    const answer = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { livemode?: unknown } | undefined;
    if ((answer?.livemode ?? false) !== false) {
      return new Response("refused in tests: a Stripe answer not in test mode", { status: 599 });
    }
    return response;
  };
}
