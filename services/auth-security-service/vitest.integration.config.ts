import { join } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { unstable_readConfig } from "wrangler";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: a test Worker (the runner) calls this service's real Worker, bundled by
 * Wrangler (test/integration/global-setup.ts), through a real service binding to its AgentApi
 * entrypoint, as agent-orchestrator will (D-128 item 2). The service connects to a real Postgres
 * with every migration as `svc_auth_app`. INSPECT_DB, a superuser connection, exists for the test
 * Worker alone, to look at rows and seed what AgentApi cannot make. Without Docker the tests are
 * skipped with the reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
const COMPATIBILITY_DATE = "2026-11-01";

/**
 * D-142 item 1: what messaging-gateway asked Telnyx for, and every line the Workers printed. Telnyx
 * is never reached: no live send in tests (Telnyx has no messaging sandbox in use here, and a
 * made-up number would still be a real request), so messaging-gateway's request stops here with a
 * 599 (a 5xx: `send_unknown`, not sent). The test Worker reads this through CAPTURE, to check the
 * code reached the request and nowhere else (no log line holds it).
 */
const telnyx: { host: string; path: string; to: unknown; code: string | undefined }[] = [];
let printed = "";
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  const decoder = new TextDecoder();
  stream.write = (chunk: unknown, ...rest: unknown[]) => {
    printed += typeof chunk === "string" ? chunk : decoder.decode(chunk as Uint8Array);
    return write(chunk, ...rest);
  };
}
async function telnyxBlocked(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const body = (await request.json().catch(() => ({}))) as { to?: unknown };
  const code = /(?:is|est) (\d{6})\./.exec(JSON.stringify(body))?.[1];
  telnyx.push({ host: url.hostname, path: url.pathname, to: body.to, code });
  return new Response("outbound blocked in tests", { status: 599 });
}
/**
 * D-251: Email Service is never reached either. notification-service's EMAIL binding is a small
 * Worker with the binding's one method, which hands each email here: taken and kept in `emails`, or
 * refused with one of Email Service's own codes while its address is in `refused` (the test Worker
 * puts it there and takes it out through CAPTURE).
 */
const emails: { to: string; text: string }[] = [];
const refused = new Set<string>();
const MAIL = `import { WorkerEntrypoint } from "cloudflare:workers";
export class Mail extends WorkerEntrypoint {
  async send(message) {
    const res = await this.env.EDGE.fetch("http://mail/", {
      method: "POST",
      body: JSON.stringify(message),
    });
    const { code, messageId } = await res.json();
    if (code !== undefined) throw Object.assign(new Error(code), { code });
    return { messageId };
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };`;
async function mailEdge(request: Request): Promise<Response> {
  const { to, text } = await request.json<{ to: string; text: string }>();
  if (refused.has(to)) return Response.json({ code: "E_RATE_LIMIT_EXCEEDED" });
  emails.push({ to, text });
  return Response.json({ messageId: `made-up-${String(emails.length)}` });
}
async function capture(request: Request): Promise<Response> {
  if (request.method === "PUT") refused.add(await request.text());
  if (request.method === "DELETE") refused.delete(await request.text());
  return Response.json({ telnyx, printed, lanes, emails });
}
/**
 * The outbox publisher's lanes (D-058), as wrangler.jsonc binds them locally: real Miniflare queues
 * from this service's real Worker; a small sink Worker consumes them all and hands each message to
 * Node, which the test Worker reads through CAPTURE (`lanes`).
 */
const lanes: { queue: string; id: string; type: string; envelope: unknown }[] = [];
const wrangler = unstable_readConfig({ config: "./wrangler.jsonc" }, { hideWarnings: true });
const producers = (wrangler.queues.producers ?? []) as { binding: string; queue: string }[];
/**
 * Our inbox and vendor-service's private lane (D-197), as wrangler.jsonc consumes them: the test
 * Worker sends vendor-service's events on the lane, and a forged one on the shared inbox.
 */
const consumers = (wrangler.queues.consumers ?? []) as {
  queue: string;
  max_batch_size?: number;
  max_retries?: number;
  dead_letter_queue?: string;
}[];
const inbox = consumers.find((c) => c.queue === "heydovo-local-auth-security-service");
const lane = consumers.find((c) => c.queue === "heydovo-local-auth-security-service-from-vendor");
if (inbox === undefined || lane === undefined) {
  throw new Error("wrangler.jsonc consumes no inbox or no vendor lane");
}
const SINK = `export default {
  async queue(batch, env) {
    for (const m of batch.messages) {
      await env.SINK.fetch("http://sink/", {
        method: "POST",
        body: JSON.stringify({ queue: batch.queue, envelope: m.body }),
      });
      m.ack();
    }
  },
};`;
async function sink(request: Request): Promise<Response> {
  const { queue, envelope } = await request.json<{
    queue: string;
    envelope: { id: string; type: string };
  }>();
  lanes.push({ queue, id: envelope.id, type: envelope.type, envelope });
  return new Response(null, { status: 204 });
}
const blocked = () => new Response("outbound blocked in tests", { status: 599 });
const peer = (name: string, root: string, db: string, bindings: Record<string, string>) => ({
  name,
  modules: [{ type: "ESModule" as const, path: join(root, "index.js") }],
  modulesRoot: root,
  compatibilityDate: COMPATIBILITY_DATE,
  compatibilityFlags: ["nodejs_compat"],
  bindings,
  hyperdrives: { HYPERDRIVE: db },
});

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      const runner = {
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
      };
      if (it.skip !== undefined) return { miniflare: runner };
      return {
        miniflare: {
          ...runner,
          hyperdrives: { INSPECT_DB: it.inspectDb },
          // vendor-service's producer on its lane (LANE_AUTH_SECURITY), and another service's on
          // our shared inbox (D-197).
          queueProducers: {
            INBOX: { queueName: inbox.queue },
            LANE: { queueName: lane.queue },
          },
          // The one binding agent-orchestrator gets (infra/bindings/allow-list.json).
          serviceBindings: {
            AGENT_API: { name: "heydovo-auth-security-service", entrypoint: "AgentApi" },
            // The secure page's methods, as api-gateway reaches them (startOtp, D-142 item 1).
            SECURE_PAGES: { name: "heydovo-auth-security-service", entrypoint: "SecurePagesApi" },
            // order-booking's one binding (the booking pages' links, consumeSecureLinks; D-169).
            ORDER_BOOKING: { name: "heydovo-auth-security-service", entrypoint: "OrderBookingApi" },
            CAPTURE: capture,
            // The default export, for its cron (the outbox publisher).
            AUTH_WORKER: { name: "heydovo-auth-security-service" },
          },
          // No outbound fetch leaves the machine.
          outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
          workers: [
            {
              // wrangler.jsonc's name, date and flags; its local variables, plus a made-up link
              // base (no real host) so links are made, and a made-up OTP pepper (test only) so
              // codes are made, and a made-up PIN pepper, email key and passkey host (test only)
              // for setup resumed (D-147).
              name: "heydovo-auth-security-service",
              modulesRoot: it.authRoot,
              modules: it.authModules,
              compatibilityDate: COMPATIBILITY_DATE,
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "auth-security-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SUPABASE_URL: "http://127.0.0.1:54321",
                SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
                SECURE_LINK_BASE_URL: "https://links.example.test/l/",
                OTP_PEPPER: "it-otp-pepper-made-up-not-real-0123456789",
                PIN_PEPPER_V1: "it-pin-pepper-made-up-not-real-0123456789",
                EMAIL_HASH_KEY_V1: "it-email-key-made-up-not-real-0123456789",
                WEBAUTHN_ORIGIN: "https://links.example.test",
                WEBAUTHN_RP_ID: "links.example.test",
              },
              hyperdrives: { HYPERDRIVE: it.authDb },
              // As wrangler.jsonc binds them: user-service's and messaging-gateway's real Workers.
              serviceBindings: {
                USER_SERVICE: {
                  name: "heydovo-user-service",
                  entrypoint: "AuthSecurityProfileApi",
                },
                MESSAGING_CODE: {
                  name: "heydovo-messaging-gateway",
                  entrypoint: "AuthSecurityCodeApi",
                },
                // Not in wrangler.jsonc yet (docs/ENV.md): notification-service's real Worker.
                NOTIFICATION_SERVICE: {
                  name: "heydovo-notification-service",
                  entrypoint: "AuthSecurityEmailApi",
                },
              },
              queueProducers: Object.fromEntries(
                producers.map((p) => [p.binding, { queueName: p.queue }]),
              ),
              queueConsumers: Object.fromEntries(
                consumers.map((c) => [
                  c.queue,
                  {
                    maxBatchTimeout: 1,
                    ...(c.max_batch_size === undefined ? {} : { maxBatchSize: c.max_batch_size }),
                    ...(c.max_retries === undefined ? {} : { maxRetries: c.max_retries }),
                    ...(c.dead_letter_queue === undefined
                      ? {}
                      : { deadLetterQueue: c.dead_letter_queue }),
                  },
                ]),
              ),
              outboundService: blocked,
            },
            {
              name: "lane-sink",
              modules: true,
              script: SINK,
              compatibilityDate: COMPATIBILITY_DATE,
              serviceBindings: { SINK: sink },
              queueConsumers: Object.fromEntries(
                producers.map((p) => [p.queue, { maxBatchTimeout: 1 }]),
              ),
            },
            {
              ...peer("heydovo-user-service", it.userRoot, it.userDb, {
                SERVICE_NAME: "user-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
              }),
              outboundService: blocked,
            },
            {
              ...peer("heydovo-notification-service", it.notifyRoot, it.notifyDb, {
                SERVICE_NAME: "notification-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "debug",
                EMAIL_HASH_KEY_V1: "it-email-key-made-up-not-real-0123456789",
              }),
              serviceBindings: {
                USER_SERVICE: { name: "heydovo-user-service", entrypoint: "NotificationEmailApi" },
                EMAIL: { name: "mail-edge", entrypoint: "Mail" },
              },
              outboundService: blocked,
            },
            {
              name: "mail-edge",
              modules: true,
              script: MAIL,
              compatibilityDate: COMPATIBILITY_DATE,
              serviceBindings: { EDGE: mailEdge },
            },
            {
              // Its local variables; the Telnyx key and hash key are made up (test only).
              ...peer("heydovo-messaging-gateway", it.messagingRoot, it.messagingDb, {
                SERVICE_NAME: "messaging-gateway",
                ENVIRONMENT: "local",
                LOG_LEVEL: "debug",
                TELNYX_PUBLIC_KEY: "A".repeat(43) + "=",
                OPT_OUT_HASH_KEY: "it-opt-out-key-made-up-not-real-0123456789",
                TELNYX_API_KEY: "it-telnyx-key-made-up-not-real",
                HEYDOVO_NUMBER_E164: "+14165550100",
                TELNYX_MESSAGING_PROFILE_ID: "00000000-0000-4000-8000-000000000000",
                TELNYX_RCS_AGENT_ID: "",
                WHATSAPP_TEMPLATES: "{}",
              }),
              outboundService: telnyxBlocked,
            },
          ],
        },
      };
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/integration/**/*.test.ts"],
    globalSetup: ["./test/integration/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 600_000,
  },
});
