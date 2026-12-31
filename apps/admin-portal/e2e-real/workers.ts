import { execFileSync } from "node:child_process";
import { type KeyObject, createPublicKey } from "node:crypto";
import { appendFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

import { unstable_getMiniflareWorkerOptions } from "wrangler";

import { ACCESS_KID, ACCESS_TEAM, REAL_PORT } from "./stack";

/**
 * The three real Workers in one Miniflare (D-126 item 2), each bundled by Wrangler as it is
 * deployed and given what its own wrangler.jsonc declares: this portal, api-gateway and
 * auth-security-service. Only what differs comes from global-setup.ts.
 *
 * What each may reach is pinned, as services/api-gateway/test/integration/outbound.ts does it: the
 * gateway its Access team's keys only, answered here from a made-up key; the other two the test's
 * Supabase Auth only. So the gateway runs unchanged, and still checks Access as it does live.
 */

const require = createRequire(import.meta.url);
/** What a wrangler.jsonc comes to for Miniflare; only these are changed here. */
interface WorkerOptions {
  bindings?: Record<string, unknown>;
  serviceBindings?: Record<string, { name?: string }>;
}

/** What is used of Miniflare, which only Wrangler depends on. */
interface MiniflareModule {
  Miniflare: new (options: object) => { ready: Promise<URL>; dispose(): Promise<void> };
  /** From the shape Wrangler's `unstable_getMiniflareWorkerOptions` gives to Miniflare 5's own. */
  convertV4MiniflareOptions: (options: object) => object;
  Response: typeof Response;
}
const {
  Miniflare,
  convertV4MiniflareOptions,
  Response: Answer,
} = createRequire(require.resolve("wrangler/package.json"))("miniflare") as MiniflareModule;

const LIMIT_MS = 600_000;

type Outbound = (request: Request) => Response | Promise<Response>;

const blocked = (): Response => new Answer("outbound blocked in tests", { status: 599 });
const notRunning = (): Response => new Answer("not running in these tests", { status: 503 });

/** Headers of one hop, or the runtime's own, are never passed on. */
const HOP =
  /^(?:host|content-length|content-encoding|connection|keep-alive|transfer-encoding|accept-encoding|cf-.*|mf-.*)$/i;

/** To the test's Supabase Auth and nowhere else. */
function supabaseOnly(origin: string): Outbound {
  return async (request) => {
    if (new URL(request.url).origin !== origin) return blocked();
    const headers = new Headers();
    request.headers.forEach((value, name) => {
      if (!HOP.test(name)) headers.set(name, value);
    });
    const res = await fetch(request.url, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? null : await request.arrayBuffer(),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const back = new Headers();
    res.headers.forEach((value, name) => {
      if (!HOP.test(name)) back.set(name, value);
    });
    return new Answer(res.status === 204 ? null : await res.arrayBuffer(), {
      status: res.status,
      headers: Object.fromEntries(back),
    });
  };
}

/** Cloudflare Access's published keys: the one the tests sign with. */
function accessKeysOnly(key: KeyObject): Outbound {
  const jwk = createPublicKey(key).export({ format: "jwk" });
  const certs = { keys: [{ ...jwk, kid: ACCESS_KID, alg: "RS256", use: "sig" }] };
  return (request) =>
    request.method === "GET" && request.url === `${ACCESS_TEAM}/cdn-cgi/access/certs`
      ? new Answer(JSON.stringify(certs), { headers: { "content-type": "application/json" } })
      : blocked();
}

const TYPES: Readonly<Record<string, string>> = {
  js: "ESModule",
  mjs: "ESModule",
  wasm: "CompiledWasm",
  bin: "Data",
  txt: "Text",
  html: "Text",
  sql: "Text",
};

export interface Stack {
  app: string;
  /** A folder of this run's own, removed after it. */
  work: string;
  /** The environment of a child process: no Cloudflare credential in it. */
  env: NodeJS.ProcessEnv;
  supabase: { origin: string; publishableKey: string };
  authDb: string;
  accessKey: KeyObject;
  /** Local values of auth-security-service's own (peppers), made up. */
  authBindings: Record<string, string>;
  gatewayBindings: Record<string, string>;
  /** Where every line the Workers print goes. */
  printed: string;
}

export async function startWorkers(stack: Stack): Promise<() => Promise<void>> {
  const services = resolve(stack.app, "../../services");
  const folders = {
    portal: stack.app,
    gateway: join(services, "api-gateway"),
    auth: join(services, "auth-security-service"),
  };

  /** The Worker as Wrangler packs it (nothing is sent), and as its wrangler.jsonc sets it up. */
  const worker = (
    folder: string,
    name: string,
    entry: string,
    change: (own: WorkerOptions) => object,
  ): object => {
    const config = join(folder, "wrangler.jsonc");
    const out = join(stack.work, name);
    execFileSync(
      join(stack.app, "node_modules/.bin/wrangler"),
      ["deploy", "--dry-run", "--outdir", out, "--config", config],
      { cwd: stack.work, stdio: "pipe", env: stack.env, timeout: LIMIT_MS },
    );
    const files = readdirSync(out).filter((file) => TYPES[file.split(".").pop() ?? ""]);
    const own = unstable_getMiniflareWorkerOptions(config).workerOptions as WorkerOptions;
    return {
      ...own,
      name,
      modulesRoot: out,
      modules: [entry, ...files.filter((file) => file !== entry)].map((file) => ({
        type: TYPES[file.split(".").pop() ?? ""],
        path: join(out, file),
      })),
      ...change(own),
    };
  };
  /** Every service the Worker binds, answering 503 but for the ones that run here. */
  const bound = (own: WorkerOptions, running: Record<string, string>): object =>
    Object.fromEntries(
      Object.entries(own.serviceBindings ?? {}).map(([binding, target]) => {
        const name = running[target.name ?? ""];
        return [binding, name === undefined ? notRunning : { ...target, name }];
      }),
    );

  const supabase = {
    SUPABASE_URL: stack.supabase.origin,
    SUPABASE_PUBLISHABLE_KEY: stack.supabase.publishableKey,
  };
  const limit = (id: string, count: number) => ({
    namespace_id: id,
    simple: { limit: count, period: 60 },
  });
  const workers = [
    worker(folders.portal, "portal", "worker.js", (own) => ({
      bindings: { ...own.bindings, ...supabase },
      // Not in wrangler.jsonc yet: a rate limit must be on infra's allow-list first.
      ratelimits: {
        AP_AUTH_IP_LIMIT: limit("9101", 30),
        AP_AUTH_ACCOUNT_LIMIT: limit("9102", 10),
        AP_AUTH_CODE_LIMIT: limit("9103", 5),
      },
      serviceBindings: bound(own, { "heydovo-api-gateway": "gateway" }),
      outboundService: supabaseOnly(stack.supabase.origin),
    })),
    worker(folders.gateway, "gateway", "index.js", (own) => ({
      bindings: { ...own.bindings, ...stack.gatewayBindings },
      serviceBindings: bound(own, { "heydovo-auth-security-service": "auth" }),
      outboundService: accessKeysOnly(stack.accessKey),
    })),
    worker(folders.auth, "auth", "index.js", (own) => ({
      bindings: {
        ...own.bindings,
        ...supabase,
        SUPABASE_JWKS_URL: `${stack.supabase.origin}/auth/v1/.well-known/jwks.json`,
        ...stack.authBindings,
      },
      hyperdrives: { HYPERDRIVE: stack.authDb },
      serviceBindings: bound(own, {}),
      queueConsumers: {},
      outboundService: supabaseOnly(stack.supabase.origin),
    })),
  ];

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: REAL_PORT,
      cf: false,
      handleStructuredLogs: ({ message }: { message: string }) => {
        appendFileSync(stack.printed, `${message}\n`);
        if (process.env["E2E_REAL_LOG"] === "1") process.stderr.write(`${message}\n`);
      },
      workers,
    }),
  );
  await mf.ready;
  return () => mf.dispose();
}
