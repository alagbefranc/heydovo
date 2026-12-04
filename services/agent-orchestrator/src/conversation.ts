import { DurableObject } from "cloudflare:workers";

import { envelopeFor, EVENTS } from "@heydovo/contracts";

import { Config } from "./config";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Outgoing } from "./messages";
import { relayFrom, servicesFrom } from "./services";
import { newState } from "./state";
import type { ConversationState } from "./state";
import { runTurn } from "./turn";
import type { Inbound, TurnOutcome } from "./turn";

/**
 * One conversation per sender (key = E.164). Messages for one number run one at a time, in order
 * (a chain, since a model call can outlast `blockConcurrencyWhile`'s limit). The state is stored
 * after every turn; a redelivered message (same provider id) is a no-op.
 */

const MessageSend = envelopeFor(EVENTS["message.send"]);
const RECENT_IDS = 50;

export interface ReceiveInput {
  phoneE164: string;
  inbound: Inbound;
  correlationId: string;
}

export type ReceiveResult = Omit<TurnOutcome, "path"> & { path: TurnOutcome["path"] | "duplicate" };

/** A key-safe digest of the provider's message id (any characters) for idempotency keys. */
export async function keyBaseFor(providerMessageId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(providerMessageId));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `ao-${hex.slice(0, 40)}`;
}

export class ConversationDO extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  async receive(input: ReceiveInput): Promise<ReceiveResult> {
    const run = this.chain.then(() => this.turn(input));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async turn(input: ReceiveInput): Promise<ReceiveResult> {
    const config = loadEnv(
      Config,
      this.env,
      createLogger({ service: serviceNameOf(this.env), correlationId: input.correlationId }),
    );
    const log = createLogger({
      service: config.SERVICE_NAME,
      correlationId: input.correlationId,
      level: config.LOG_LEVEL,
    });
    const state = (await this.ctx.storage.get<ConversationState>("state")) ?? newState();
    if (state.recent.includes(input.inbound.providerMessageId)) {
      return { path: "duplicate", outgoing: [], modelCalls: 0 };
    }
    const keyBase = await keyBaseFor(input.inbound.providerMessageId);
    const outcome = await runTurn(state, input.inbound, {
      relay: relayFrom(this.env.MESSAGING_GATEWAY),
      services: servicesFrom(this.env),
      phoneE164: input.phoneE164,
      ourNumber: config.HEYDOVO_NUMBER_E164,
      now: () => Date.now(),
      log,
      correlationId: input.correlationId,
      keyBase,
    });
    // Sent before the state is stored: if a send fails, the event is retried and the turn runs
    // again (the queue's idempotency keys make a repeated send of the same reply a no-op).
    await this.send(input, outcome.outgoing, keyBase, state.locale);
    state.recent = [...state.recent, input.inbound.providerMessageId].slice(-RECENT_IDS);
    await this.ctx.storage.put("state", state);
    log.info("turn", {
      path: outcome.path,
      modelCalls: outcome.modelCalls,
      sent: outcome.outgoing.length,
    });
    return outcome;
  }

  /** Each reply as `message.send` to messaging-gateway's inbox, checked against the contract. */
  private async send(
    input: ReceiveInput,
    outgoing: readonly Outgoing[],
    keyBase: string,
    locale: "en" | "fr",
  ): Promise<void> {
    for (const [index, message] of outgoing.entries()) {
      const envelope = MessageSend.parse({
        id: uuidv7(),
        type: "message.send",
        version: 1,
        occurredAt: new Date().toISOString(),
        correlationId: input.correlationId,
        idempotencyKey: `${keyBase}:out${String(index)}`,
        actor: { kind: "agent" },
        data: {
          toE164: input.phoneE164,
          text: message.text,
          ...(message.buttons === undefined ? {} : { buttons: message.buttons }),
          ...(message.linkButton === undefined ? {} : { linkButton: message.linkButton }),
          locale,
          priority: "normal",
        },
      });
      await this.env.TO_MESSAGING_GATEWAY.send(envelope);
    }
  }
}
