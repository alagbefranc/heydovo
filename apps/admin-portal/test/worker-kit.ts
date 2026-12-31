import { afterEach, beforeEach, vi } from "vitest";

import type { RateLimit } from "../src/worker/limits";
import { type PortalEnv, portalWorker } from "../src/worker/portal-worker";
import { COOKIES } from "../src/worker/session";
import { now } from "./tokens";

export { jwt, now, token } from "./tokens";

/**
 * What the Worker's own tests share. Supabase Auth and api-gateway are scripted: what they answer
 * is the input, and what the Worker does with it (cookies, codes, which calls it makes, what it
 * sends on) is what is tested. The same paths run against the real services in e2e-real/.
 *
 * `Limiter` stands in for a Workers rate limiting binding (`limit({ key })`), counting per key with
 * no window: enough to see which key each request is counted under and what happens past the limit.
 */

export const ORIGIN = "https://admin.heydovo.com";
const SUPABASE = "https://project.supabase.test";

export class Limiter implements RateLimit {
  readonly keys: string[] = [];
  constructor(private readonly max: number) {}
  limit({ key }: { key: string }): Promise<{ success: boolean }> {
    this.keys.push(key);
    return Promise.resolve({ success: this.keys.filter((k) => k === key).length <= this.max });
  }
}

interface Call {
  path: string;
  auth: string | null;
  body: string;
}

export interface Kit {
  /** Every call the Worker made to Supabase Auth, in order. */
  calls: Call[];
  /** Supabase's answer by the start of its path; anything else is a 204. */
  answers: Record<string, () => Response | Promise<Response>>;
  /** Every request api-gateway got. */
  gateway: Request[];
  gatewayAnswer: () => Response | Promise<Response>;
  /** What the Worker left running after its answer (`ctx.waitUntil`). */
  later: Promise<unknown>[];
  /** What the Worker logged. */
  logged: string[];
  pages: number;
  env: PortalEnv & {
    AP_AUTH_IP_LIMIT: Limiter;
    AP_AUTH_ACCOUNT_LIMIT: Limiter;
    AP_AUTH_CODE_LIMIT: Limiter;
  };
}

export const kit = {} as Kit;

const inner = {
  fetch: (): Promise<Response> => {
    kit.pages += 1;
    return Promise.resolve(
      new Response("<!doctype html><title>page</title>", {
        headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "leak=1" },
      }),
    );
  },
};

export const ctx = {
  waitUntil: (work: Promise<unknown>): void => {
    kit.later.push(work);
  },
};
/** Everything the Worker left for after its answer is done; it must never fail. */
export const settled = (): Promise<unknown> => Promise.all(kit.later);

export const workerWith = (staffPortalEnabled: unknown, buildEnvironment: unknown = "local") =>
  portalWorker(inner, { buildEnvironment, staffPortalEnabled });
export const worker = workerWith(true);

export function useKit(): void {
  beforeEach(() => {
    Object.assign(kit, {
      calls: [],
      answers: {},
      gateway: [],
      gatewayAnswer: () => Response.json({ blocks: [] }),
      later: [],
      logged: [],
      pages: 0,
      env: {
        ENVIRONMENT: "local",
        SUPABASE_URL: SUPABASE,
        SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test-made-up-key",
        API_GATEWAY: {
          fetch: (request: Request) => {
            kit.gateway.push(request);
            return Promise.resolve(kit.gatewayAnswer());
          },
        },
        AP_AUTH_IP_LIMIT: new Limiter(1_000),
        AP_AUTH_ACCOUNT_LIMIT: new Limiter(1_000),
        AP_AUTH_CODE_LIMIT: new Limiter(1_000),
      },
    } satisfies Kit);
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      kit.logged.push(String(line));
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const path = `${url.pathname}${url.search}`.replace("/auth/v1", "");
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      kit.calls.push({ path, auth: headers.get("authorization"), body });
      const key = Object.keys(kit.answers).find((p) => path.startsWith(p));
      const answer = key === undefined ? undefined : kit.answers[key];
      return answer === undefined ? new Response(null, { status: 204 }) : await answer();
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
}

export const tokensAnswer =
  (access: string, refresh = "rt-new") =>
  () =>
    Response.json({ access_token: access, refresh_token: refresh });

const packed = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The cookie between the password and the code, as the Worker packs it. */
export const pendingCookie = (a: string, more: object = {}): string =>
  `${COOKIES.pending}=${packed({ a, r: "rt-pending", f: "factor-1", ...more })}`;
export const enrolCookie = (a: string, f = ""): string =>
  `${COOKIES.enrol}=${packed({ a, r: "rt-enrol", f })}`;

/** The cookies of a signed-in browser, `idleIn` seconds from its deadline. */
export const sessionCookie = (access: string, refresh = "rt-1", idleIn = 1_800): string =>
  `${COOKIES.access}=${access}; ${COOKIES.refresh}=${String(now() + idleIn)}.${refresh}; ${COOKIES.seen}=1`;

export function post(
  path: string,
  body: unknown = {},
  cookie?: string,
  headers: Record<string, string> = {},
  to = worker,
): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7",
      ...(cookie === undefined ? {} : { cookie }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  // As Cloudflare's edge marks a request it received (the IP header is then trusted).
  Object.defineProperty(request, "cf", { value: {} });
  return to.fetch(request, kit.env, ctx);
}

export const get = (
  path: string,
  cookie?: string,
  headers: Record<string, string> = {},
  to = worker,
) =>
  to.fetch(
    new Request(`${ORIGIN}${path}`, {
      headers: { ...(cookie === undefined ? {} : { cookie }), ...headers },
    }),
    kit.env,
    ctx,
  );

export const errorOf = async (r: Response) =>
  ((await r.json()) as { error: { code: string; requestId: string } }).error;
export const codeOf = async (r: Response) => (await errorOf(r)).code;

/** What Supabase Auth was asked, in order: each path with the token it came with. */
export const asked = () => kit.calls.map((c) => `${c.path} ${c.auth ?? ""}`.trim());

const setCookies = (r: Response) => r.headers.getSetCookie();
/** Whether the answer deletes this cookie. */
export const cleared = (r: Response, name: string) =>
  setCookies(r).some((c) => c.startsWith(`${name}=;`) && c.includes("Max-Age=0"));
/** The value the answer gives this cookie, or undefined when it sets none. */
export const setTo = (r: Response, name: string) =>
  setCookies(r)
    .find((c) => c.startsWith(`${name}=`) && !c.includes("Max-Age=0"))
    ?.split(";")[0]
    ?.slice(name.length + 1);
export const maxAgeOf = (r: Response, name: string) =>
  Number(/Max-Age=(\d+)/.exec(setCookies(r).find((c) => c.startsWith(`${name}=`)) ?? "")?.[1]);

/** A browser's cookies after an answer: what it had, with what the answer sets and deletes. */
export function after(cookie: string, r: Response): string {
  const jar = new Map(
    cookie
      .split("; ")
      .filter((c) => c !== "")
      .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const),
  );
  for (const c of setCookies(r)) {
    const pair = c.split(";")[0] ?? "";
    const name = pair.slice(0, pair.indexOf("="));
    if (c.includes("Max-Age=0")) jar.delete(name);
    else jar.set(name, pair.slice(name.length + 1));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}
