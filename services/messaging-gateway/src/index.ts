import { SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { kvAlerter } from "./alerts";
import { blooioSender } from "./blooio-send";
import type { LineSender } from "./blooio-send";
import { importBlooioSecret } from "./blooio-verify";
import { Config, ownNumbers } from "./config";
import {
  hyperdriveConnect,
  postgresDb,
  postgresModelUse,
  postgresRelayStore,
  postgresStore,
} from "./db";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { createLogger } from "./lib/logger";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { lookupRpc } from "./lookup";
import { menuRpc } from "./menu";
import { otpRpc } from "./otp";
import { handleSend, reapSends } from "./outbound";
import { ERASURE_RETRY_SECONDS, erasureGaveUp, handleClosed } from "./privacy";
import { publishAndReport } from "./publisher";
import { relayRpc } from "./relay";
import { runRetention } from "./retention";
import { desiredFor, driftDue, runDriftCheck } from "./settings";
import type { DriftDeps, DriftState } from "./settings";
import { telnyxSender } from "./telnyx-send";
import { userServiceErasureTarget } from "./user-service";
import { importPublicKey } from "./verify";
import { runWatch } from "./watch";
import { handleBlooioWebhook, handleWebhook, sweepMedia } from "./webhook";

/**
 * messaging-gateway, step 8 slices 1 and 2: receiving and sending (CLAUDE.md).
 * - `POST /webhooks/messaging`: the messaging profile's webhook (src/webhook.ts): inbound messages
 *   and the receipts of our sends.
 * - `POST /webhooks/blooio`: the Blooio iMessage line's webhook (D-162; src/webhook.ts
 *   `handleBlooioWebhook`): customers' iMessages, behind IMESSAGE_ENABLED.
 * - `GET /health`.
 * - queue: this service's inbox: `message.send` (src/outbound.ts) and, slice 6, `user.closed`
 *   (erasure, src/privacy.ts; D-119).
 * - scheduled, every minute: ends sends left in a try (src/outbound.ts `reapSends`), publishes
 *   messages whose photo copy never finished (src/webhook.ts `sweepMedia`), then the outbox
 *   publisher (src/publisher.ts), which also runs after each commit that may have written an event.
 * - RPC, slice 3: `AuthSecurityLookupApi.lookupNumber` (src/lookup.ts), for auth-security alone.
 * - RPC, slice 4: `AgentOrchestratorRelayApi.relayModel` (src/relay.ts), the model relay, for
 *   agent-orchestrator alone. Each entrypoint exposes one method; the default export has none.
 * - RPC, D-142 item 1: `AuthSecurityCodeApi.sendOneTimeCode` (src/otp.ts), texts auth-security's
 *   one-time code, for auth-security alone.
 * - RPC, the menu import (the owner, 2026-12-23): `CatalogueQuotesMenuApi.readMenuPage`
 *   (src/menu.ts), for catalogue-quotes-service alone. Not built: it answers UNAVAILABLE.
 * - slice 5, on the same cron: the Telnyx drift check (src/settings.ts) and alert records in OPS_KV
 *   for ops-monitor (src/alerts.ts, D-118 item 2).
 * - slice 6, on the same cron: the daily retention job (src/retention.ts, docs/ALGORITHMS.md §22).
 * - on the same cron, every 5 minutes: the runaway watch (src/watch.ts), which tells the owner
 *   when texts or model use pass a limit of src/limits.ts.
 */

/** Queue messages that ask for an erasure (src/privacy.ts); the others are texts to send. */
const isClosing = (message: Message): boolean =>
  (message.body as { type?: unknown } | null)?.type === "user.closed";

const keys = new WeakMap<object, Promise<CryptoKey>>();

/** The Blooio iMessage line, only with IMESSAGE_ENABLED on (D-162); the config requires its values then. */
function lineFor(config: Config): { line?: LineSender } {
  const apiKey = config.BLOOIO_LINE_API_KEY;
  const channelId = config.BLOOIO_CHANNEL_ID;
  if (config.IMESSAGE_ENABLED !== "true" || apiKey === undefined || channelId === undefined) {
    return {};
  }
  return { line: blooioSender({ apiKey, channelId }, (url, init) => fetch(url, init)) };
}
const blooioKeys = new WeakMap<object, Promise<CryptoKey>>();

/**
 * Dovo's own numbers for this Worker. With the iMessage line on and its number not set, only the
 * check for that number is skipped, and the log says so once per Worker instance, never per message.
 */
const toldUnset = new WeakSet();
function ownNumbersOf(env: Env, config: Config, log: Logger): readonly string[] {
  if (
    config.IMESSAGE_ENABLED === "true" &&
    config.BLOOIO_LINE_NUMBER_E164 === undefined &&
    !toldUnset.has(env)
  ) {
    toldUnset.add(env);
    log.warn("own_line_number_unset", { variable: "BLOOIO_LINE_NUMBER_E164" });
  }
  return ownNumbers(config);
}

const publishNow = (env: Env, log: Logger) =>
  publishAndReport(
    postgresDb(hyperdriveConnect(env.HYPERDRIVE, log)),
    env as unknown as Record<string, unknown>,
    log,
  );

/** The publisher after a commit (and after `first`): never fails the request; the sweep retries. */
function publishLater(
  env: Env,
  ctx: ExecutionContext,
  log: Logger,
  first?: Promise<unknown>,
): void {
  ctx.waitUntil(
    (first ?? Promise.resolve())
      .then(() => publishNow(env, log))
      .catch((error: unknown) => {
        log.warn("outbox_publish_failed", { errorType: (error as Error).name });
      }),
  );
}

/** The daily retention job on the minute cron (src/retention.ts). Never throws. */
async function retain(env: Env, log: Logger): Promise<void> {
  try {
    const kv = env.OPS_KV;
    await runRetention({
      store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, log)),
      media: env.MEDIA_BUCKET,
      state: { get: (key) => kv.get(key), put: (key, value) => kv.put(key, value) },
      now: () => Date.now(),
      log,
    });
  } catch (error) {
    log.error("retention_failed", { errorType: (error as Error).name });
  }
}

const opsState = (kv: KVNamespace): DriftState => ({
  get: (key) => kv.get(key),
  put: (key, value, ttlSeconds) =>
    kv.put(key, value, ttlSeconds === undefined ? undefined : { expirationTtl: ttlSeconds }),
  delete: (key) => kv.delete(key),
});

/**
 * The Telnyx drift check on the minute cron (src/settings.ts), every 5 minutes. Off locally; refuses
 * to run when the vars differ from the repository's pinned profile or number. Never throws.
 */
async function checkDrift(env: Env, scheduledTime: number, base: Logger): Promise<void> {
  if (!driftDue(scheduledTime)) return;
  let log = base;
  try {
    const config = loadEnv(Config, env, log);
    log = createLogger({
      service: config.SERVICE_NAME,
      correlationId: uuidv7(),
      level: config.LOG_LEVEL,
    });
    const desired = desiredFor(
      config.ENVIRONMENT,
      config.TELNYX_MESSAGING_PROFILE_ID,
      config.HEYDOVO_NUMBER_E164,
    );
    if (desired === "off") return;
    if (typeof desired === "string") {
      // "missing" (no desired state for a hosted environment) or "mismatch" (vars ≠ repository).
      log.error("telnyx_drift_refused", { reason: desired });
      return;
    }
    const relayStore = postgresRelayStore(hyperdriveConnect(env.HYPERDRIVE, log));
    const deps: DriftDeps = {
      apiKey: config.TELNYX_API_KEY,
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      log,
      desired,
      state: opsState(env.OPS_KV),
      killSwitchOn: () => relayStore.killSwitchOn(),
      flagKillSwitch: (reason) => relayStore.setFlag("kill_switch", new Date(), reason),
      alert: kvAlerter(env.OPS_KV, () => Date.now(), log),
    };
    await runDriftCheck(deps);
  } catch (error) {
    log.error("telnyx_drift_failed", { errorType: (error as Error).name });
  }
}

function sender(config: ReturnType<typeof loadEnv<typeof Config>>) {
  return telnyxSender(
    {
      apiKey: config.TELNYX_API_KEY,
      from: config.HEYDOVO_NUMBER_E164,
      messagingProfileId: config.TELNYX_MESSAGING_PROFILE_ID,
      rcsAgentId: config.TELNYX_RCS_AGENT_ID,
    },
    (input, init) => fetch(input, init),
  );
}

/**
 * auth-security-service alone (packages/contracts `lookupNumber.callers`): which Worker may bind
 * this entrypoint is infra/bindings/allow-list.json's row for it (auth-security-service only,
 * D-115). The hold is the settings default (72 h): the settings KV is not bound to
 * this service yet [stand-in, as auth-security's].
 */
export class AuthSecurityLookupApi extends WorkerEntrypoint<Env> {
  async lookupNumber(input: unknown, meta: unknown): Promise<unknown> {
    return lookupRpc(
      input,
      meta,
      (correlationId) => {
        const log = createLogger({ service: serviceNameOf(this.env), correlationId });
        let config: ReturnType<typeof loadEnv<typeof Config>>;
        try {
          config = loadEnv(Config, this.env, log);
        } catch {
          return undefined;
        }
        return {
          apiKey: config.TELNYX_API_KEY,
          fetch: (url, init) => fetch(url, init),
          now: () => Date.now(),
          holdHours: SETTINGS_DEFAULTS.simChangeHoldHours,
          log: createLogger({
            service: config.SERVICE_NAME,
            correlationId,
            level: config.LOG_LEVEL,
          }),
        };
      },
      () => Date.now(),
    );
  }
}

/**
 * auth-security-service alone (packages/contracts `sendOneTimeCode.callers` and
 * `MESSAGING_CODE_ENTRYPOINT`; infra/bindings/allow-list.json, D-142 item 1).
 */
export class AuthSecurityCodeApi extends WorkerEntrypoint<Env> {
  async sendOneTimeCode(input: unknown, meta: unknown): Promise<unknown> {
    return otpRpc(input, meta, (correlationId) => {
      let log = createLogger({ service: serviceNameOf(this.env), correlationId });
      let config: ReturnType<typeof loadEnv<typeof Config>>;
      try {
        config = loadEnv(Config, this.env, log);
      } catch {
        return undefined;
      }
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      return {
        store: postgresStore(hyperdriveConnect(this.env.HYPERDRIVE, log)),
        sender: sender(config),
        optOutKey: config.OPT_OUT_HASH_KEY,
        now: () => Date.now(),
        log,
        ownNumbers: ownNumbersOf(this.env, config, log),
      };
    });
  }
}

/**
 * agent-orchestrator alone (packages/contracts `relayModel.callers`; infra/bindings/allow-list.json,
 * D-116). Limits and budget are constants in src/relay.ts: the settings KV is not bound to this
 * service yet [stand-in, as lookup's hold].
 */
export class AgentOrchestratorRelayApi extends WorkerEntrypoint<Env> {
  async relayModel(input: unknown, meta: unknown): Promise<unknown> {
    return relayRpc(input, meta, (correlationId) => {
      let log = createLogger({ service: serviceNameOf(this.env), correlationId });
      let config: ReturnType<typeof loadEnv<typeof Config>>;
      try {
        config = loadEnv(Config, this.env, log);
      } catch {
        return undefined;
      }
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      return {
        apiKey: config.TELNYX_API_KEY,
        fetch: (url, init) => fetch(url, init),
        now: () => Date.now(),
        store: postgresRelayStore(hyperdriveConnect(this.env.HYPERDRIVE, log)),
        hashKey: config.OPT_OUT_HASH_KEY,
        log,
        alert: kvAlerter(this.env.OPS_KV, () => Date.now(), log),
      };
    });
  }
}

/**
 * catalogue-quotes-service alone (packages/contracts `readMenuPage.callers` and
 * `MESSAGING_MENU_ENTRYPOINT`). Not built: it answers UNAVAILABLE (src/menu.ts, D-119 item 4), and
 * infra/bindings/allow-list.json has no row for it, so no Worker can bind it yet.
 */
export class CatalogueQuotesMenuApi extends WorkerEntrypoint<Env> {
  async readMenuPage(input: unknown, meta: unknown): Promise<unknown> {
    return menuRpc(input, meta);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { pathname } = new URL(request.url);
      if (pathname === "/health") {
        if (request.method !== "GET") throw methodNotAllowed();
        return json(
          { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
          200,
          correlationId,
        );
      }
      if (pathname === "/webhooks/blooio") {
        // Without the secret the route does not exist, whatever the method (D-162 reading 8).
        const secret = config.BLOOIO_WEBHOOK_SECRET;
        if (secret === undefined) throw notFound();
        if (request.method !== "POST") throw methodNotAllowed();
        let key = blooioKeys.get(env);
        if (key === undefined) {
          key = importBlooioSecret(secret);
          blooioKeys.set(env, key);
        }
        const response = await handleBlooioWebhook(
          {
            store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, log)),
            now: () => Date.now(),
            log,
            optOutKey: config.OPT_OUT_HASH_KEY,
            limiter: env.RATE_LIMIT_INBOUND,
            enabled: config.IMESSAGE_ENABLED === "true",
            key: await key,
            channelId: config.BLOOIO_CHANNEL_ID,
            ownNumbers: ownNumbersOf(env, config, log),
          },
          request,
          correlationId,
        );
        if (response.status === 200) publishLater(env, ctx, log);
        return response;
      }
      if (pathname !== "/webhooks/messaging") throw notFound();
      if (request.method !== "POST") throw methodNotAllowed();
      let publicKey = keys.get(env);
      if (publicKey === undefined) {
        publicKey = importPublicKey(config.TELNYX_PUBLIC_KEY);
        keys.set(env, publicKey);
      }
      const response = await handleWebhook(
        {
          store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, log)),
          now: () => Date.now(),
          log,
          publicKey: await publicKey,
          optOutKey: config.OPT_OUT_HASH_KEY,
          profileId: config.TELNYX_MESSAGING_PROFILE_ID,
          media: {
            bucket: env.MEDIA_BUCKET,
            fetch: (input, init) => fetch(input, init),
            apiKey: config.TELNYX_API_KEY,
            ourNumber: config.HEYDOVO_NUMBER_E164,
            log,
          },
          defer: (work) => {
            publishLater(env, ctx, log, work);
          },
          limiter: env.RATE_LIMIT_INBOUND,
          ownNumbers: ownNumbersOf(env, config, log),
        },
        request,
        correlationId,
      );
      if (response.status === 200) publishLater(env, ctx, log);
      return response;
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { errorType: (error as Error).name });
      return json(body, status, correlationId);
    }
  },

  async queue(batch, env, ctx): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    let config: ReturnType<typeof loadEnv<typeof Config>>;
    try {
      config = loadEnv(Config, env, log);
    } catch {
      // As fetch: missing config is logged by loadEnv; the batch waits, the same way every time.
      batch.retryAll({ delaySeconds: 30 });
      return;
    }
    const deps = {
      store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, log)),
      now: () => Date.now(),
      log: createLogger({
        service: config.SERVICE_NAME,
        correlationId: uuidv7(),
        level: config.LOG_LEVEL,
      }),
      optOutKey: config.OPT_OUT_HASH_KEY,
      sender: sender(config),
      templates: config.WHATSAPP_TEMPLATES,
      ownNumbers: ownNumbersOf(env, config, log),
      ...lineFor(config),
    };
    const erasure = {
      store: deps.store,
      target: userServiceErasureTarget(env.USER_SERVICE as unknown as RpcStub),
      media: env.MEDIA_BUCKET,
      hashKey: config.OPT_OUT_HASH_KEY,
      now: deps.now,
      log: deps.log,
      alert: kvAlerter(env.OPS_KV, deps.now, deps.log),
    };
    // Texts first: a closing can wait 9 seconds on user-service, and a text can be a PIN link.
    for (const message of batch.messages.filter((m) => !isClosing(m))) {
      try {
        const decision = await handleSend(deps, message.body, message.attempts);
        if (decision === "ack") message.ack();
        else message.retry({ delaySeconds: 30 });
      } catch (error) {
        deps.log.error("send_store_failed", { errorType: (error as Error).name });
        message.retry({ delaySeconds: 30 });
      }
    }
    for (const message of batch.messages.filter(isClosing)) {
      try {
        if ((await handleClosed(erasure, message.body, message.timestamp)) === "ack") {
          message.ack();
          continue;
        }
      } catch (error) {
        deps.log.error("erasure_failed", { errorType: (error as Error).name });
      }
      const delaySeconds = ERASURE_RETRY_SECONDS[message.attempts - 1];
      // No wait left: this was the last delivery, and the retry sends it to the dead-letter queue.
      if (delaySeconds === undefined) await erasureGaveUp(erasure, message.body, message.id);
      message.retry({ delaySeconds: delaySeconds ?? 0 });
    }
    publishLater(env, ctx, deps.log);
  },

  async scheduled(controller, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    const deps = {
      store: postgresStore(hyperdriveConnect(env.HYPERDRIVE, log)),
      now: () => Date.now(),
      log,
    };
    // Independent of the sweeps: started first, never rejects, awaited whatever they do.
    const drift = checkDrift(env, controller.scheduledTime, log);
    // Each step on its own: a sweep that fails never stops the next, nor the outbox publisher.
    const steps = [
      ["sends", () => reapSends(deps)],
      ["photos", () => sweepMedia(deps)],
      ["outbox", () => publishNow(env, log)],
    ] as const;
    for (const [step, run] of steps) {
      try {
        await run();
      } catch (error) {
        log.error("sweep_failed", { step, errorType: (error as Error).name });
      }
    }
    await drift;
    // After the sweeps, whatever they did; neither ever throws.
    if (driftDue(controller.scheduledTime)) {
      await runWatch({
        ...deps,
        model: postgresModelUse(hyperdriveConnect(env.HYPERDRIVE, log)),
        state: opsState(env.OPS_KV),
        alert: kvAlerter(env.OPS_KV, () => Date.now(), log),
      });
    }
    await retain(env, log);
  },
} satisfies ExportedHandler<Env>;
