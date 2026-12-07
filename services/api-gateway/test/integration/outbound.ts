/**
 * What the real Workers may reach in test/integration: each outbound call is passed on from Node
 * to its one allowed URL or host, and anything else is blocked (599). Used by
 * vitest.integration.config.ts; no Worker reaches the network any other way.
 */

export const blocked = (): Response => new Response("outbound blocked in tests", { status: 599 });

/** Hop-by-hop and runtime headers are never passed on, either way; Node's fetch sets its own. */
function dropped(name: string): boolean {
  return /^(?:host|content-length|content-encoding|connection|keep-alive|transfer-encoding|accept-encoding|upgrade|cf-.*|mf-.*|x-forwarded-.*)$/i.test(
    name,
  );
}

/** The request as the Worker sent it (method, headers, body), and the answer as it came back. */
async function passOn(request: Request, timeoutMs: number): Promise<Response> {
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (!dropped(name)) headers.set(name, value);
  });
  const answer = await fetch(request.url, {
    method: request.method,
    headers,
    body: ["GET", "HEAD"].includes(request.method) ? null : await request.arrayBuffer(),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const back = new Headers();
  answer.headers.forEach((value, name) => {
    if (!dropped(name)) back.set(name, value);
  });
  const empty = answer.status === 204 || answer.status === 304;
  return new Response(empty ? null : await answer.arrayBuffer(), {
    status: answer.status,
    headers: back,
  });
}

/** Turnstile's siteverify: the gateway's one outbound call. */
export const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * How siteverify answered, so a test can see Turnstile was really asked: the passes, the
 * refusals, and the hostname of the last pass.
 */
export const siteverify: { passed: number; refused: number; hostname?: string } = {
  passed: 0,
  refused: 0,
};

/** The gateway's outbound: siteverify only (POST to that exact URL), counted by its answer. */
export async function gatewayOutbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (`${url.origin}${url.pathname}` !== SITEVERIFY || request.method !== "POST") return blocked();
  const answer = await passOn(request, 15_000);
  let parsed: { success?: unknown; hostname?: unknown } = {};
  try {
    parsed = await answer.clone().json<{ success?: unknown; hostname?: unknown }>();
  } catch {
    // Not JSON (an outage page): counted as neither; the gateway answers it as unavailable.
  }
  if (answer.status === 200 && parsed.success === true) {
    siteverify.passed += 1;
    siteverify.hostname = String(parsed.hostname);
  }
  if (answer.status === 200 && parsed.success === false) siteverify.refused += 1;
  return answer;
}

const STRIPE = "https://api.stripe.com";

/**
 * The wallet's outbound when it holds the sandbox's test key: Stripe's API host only (the wallet's
 * adapter calls nothing else, src/stripe-fetch.ts).
 */
export async function stripeOutbound(request: Request): Promise<Response> {
  if (new URL(request.url).origin !== STRIPE) return blocked();
  return await passOn(request, 30_000);
}
