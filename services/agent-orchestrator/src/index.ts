import { envelopeFor, EVENTS } from "@heydovo/contracts";

import { Config } from "./config";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";

export { ConversationDO } from "./conversation";

/**
 * agent-orchestrator, step 16 phase 1 (PLAN-step16.md). The default export answers `GET /health`
 * and consumes this service's inbox: each `message.received` goes to the sender's ConversationDO.
 * The Worker has no route and no RPC entrypoint yet (the voice session is step 21).
 * With AGENT_ENABLED off (the default everywhere) every message is acked and nothing is sent.
 */

const MessageReceived = envelopeFor(EVENTS["message.received"]);

export default {
  fetch(request, env): Response {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    try {
      const config = loadEnv(Config, env, log);
      const { pathname } = new URL(request.url);
      if (pathname === "/health" && request.method === "GET") {
        return Response.json({
          status: "ok",
          service: config.SERVICE_NAME,
          environment: config.ENVIRONMENT,
        });
      }
      return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
    } catch {
      return Response.json(
        { error: { code: "UNAVAILABLE", message: "Unavailable" } },
        { status: 503 },
      );
    }
  },

  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    let config: Config;
    try {
      config = loadEnv(Config, env, log);
    } catch {
      batch.retryAll({ delaySeconds: 30 });
      return;
    }
    const level = config.LOG_LEVEL;
    const logFor = (correlationId: string) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level });
    // Each message on its own: one slow turn never holds up another number's (an emergency
    // included). The ConversationDO already runs one number's messages one at a time, in order.
    await Promise.allSettled(
      batch.messages.map(async (message) => {
        const parsed = MessageReceived.safeParse(message.body);
        if (!parsed.success) {
          // Not ours to handle (or broken): never acted on, never retried into a loop.
          log.warn("event_invalid", { fields: parsed.error.issues.map((i) => i.path.join(".")) });
          message.ack();
          return;
        }
        const { data, correlationId } = parsed.data;
        const mlog = logFor(correlationId);
        if (config.AGENT_ENABLED !== "true") {
          mlog.info("agent_disabled");
          message.ack();
          return;
        }
        if (data.fromE164 === undefined) {
          // WhatsApp users known only by BSUID: phase 2.
          mlog.warn("bsuid_not_supported");
          message.ack();
          return;
        }
        try {
          const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(data.fromE164));
          await stub.receive({
            phoneE164: data.fromE164,
            correlationId,
            inbound: {
              providerMessageId: data.providerMessageId,
              type: data.type,
              textRedacted: data.textRedacted,
              redactions: data.redactions,
              ...(data.buttonId === undefined ? {} : { buttonId: data.buttonId }),
            },
          });
          message.ack();
        } catch (error) {
          mlog.error("turn_failed", { errorType: error instanceof Error ? error.name : "unknown" });
          message.retry({ delaySeconds: 10 });
        }
      }),
    );
  },
} satisfies ExportedHandler<Env>;
