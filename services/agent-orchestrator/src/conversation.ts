import { DurableObject } from "cloudflare:workers";

import { agentOrchestratorEvents, envelopeFor, EVENTS } from "@heydovo/contracts";
import { RpcError, writeEvent } from "@heydovo/sdk";
import type { SqlDb } from "@heydovo/sdk";

import { Config } from "./config";
import {
  detachEarlierOwner,
  hyperdriveConnect,
  insertLog,
  insertRoute,
  postgresDb,
  touchConversation,
} from "./db";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { fromTemplate } from "./messages";
import type { Outgoing } from "./messages";
import { PROMPT_VERSION, systemPrompt } from "./prompt";
import { outbox, publish } from "./publisher";
import { relayFrom, servicesFrom } from "./services";
import { newState, RETAIN_MS } from "./state";
import type { ConversationState } from "./state";
import { runTurn } from "./turn";
import type { Inbound, TurnOutcome } from "./turn";
import { updateFor } from "./updates";
import type { StatusFacts, UpdateEvent } from "./updates";

/**
 * One conversation per sender (key = E.164). Messages for one number run one at a time, in order
 * (a chain, since a model call can outlast `blockConcurrencyWhile`'s limit). The state is stored
 * after every turn; a redelivered message (same provider id) is a no-op.
 * - Each turn is logged in `agent.agent_logs` (names and codes only, src/db.ts) with the routes of
 *   the orders it learned about, and a handoff's event, in one transaction. A handoff whose event
 *   cannot be written is not started (no one would be told). Logging never stops a reply.
 * - `notify` sends one status update (src/updates.ts) as a template; no model.
 * - Retention (§22): every message or update sets the alarm 12 months ahead; the alarm, or `erase`
 *   (`user.closed`), deletes everything this object holds. History older than 12 months is dropped
 *   at each turn (src/state.ts `commitHistory`).
 * The sender's number is kept in this object's own storage (it is its name), never in Postgres.
 */

const MessageSend = envelopeFor(EVENTS["message.send"]);
const RECENT_IDS = 50;

export interface ReceiveInput {
  phoneE164: string;
  inbound: Inbound;
  correlationId: string;
}

export type ReceiveResult = Omit<TurnOutcome, "path"> & { path: TurnOutcome["path"] | "duplicate" };

export interface NotifyInput {
  event: UpdateEvent;
  ref: string;
  facts: StatusFacts | undefined;
  /** The order's person (order-booking's getStatus found it for them). */
  ownerId: string;
}

export type NotifyResult = "sent" | "duplicate" | "nothing_to_send" | "no_number" | "not_owner";

/** A key-safe digest of the provider's message id (any characters) for idempotency keys. */
export async function keyBaseFor(providerMessageId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(providerMessageId));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `ao-${hex.slice(0, 40)}`;
}

let promptSha: Promise<string> | undefined;
/** The SHA-256 of the system prompt's fixed text (agent.prompt_versions). */
function promptSha256(): Promise<string> {
  promptSha ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(systemPrompt("en") + systemPrompt("fr")))
    .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""));
  return promptSha;
}

export class ConversationDO extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  async receive(input: ReceiveInput): Promise<ReceiveResult> {
    return this.queued(() => this.turn(input));
  }

  /** One status update (src/updates.ts), at most once per event. */
  async notify(input: NotifyInput): Promise<NotifyResult> {
    return this.queued(() => this.update(input));
  }

  /** Erasure (`user.closed`, §22): everything this object holds, and its alarm. */
  async erase(): Promise<void> {
    return this.queued(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  /** 12 months without a message or an update: everything goes (§22). */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private config(correlationId: string) {
    return loadEnv(
      Config,
      this.env,
      createLogger({ service: serviceNameOf(this.env), correlationId }),
    );
  }

  private logger(correlationId: string): Logger {
    const config = this.config(correlationId);
    return createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
  }

  private db(): SqlDb {
    return postgresDb(hyperdriveConnect(this.env.HYPERDRIVE));
  }

  private async conversationId(): Promise<string> {
    const known = await this.ctx.storage.get<string>("conversationId");
    if (known !== undefined) return known;
    const id = uuidv7();
    await this.ctx.storage.put("conversationId", id);
    return id;
  }

  private async turn(input: ReceiveInput): Promise<ReceiveResult> {
    const config = this.config(input.correlationId);
    const log = this.logger(input.correlationId);
    const started = Date.now();
    const state = (await this.ctx.storage.get<ConversationState>("state")) ?? newState();
    if (state.recent.includes(input.inbound.providerMessageId)) {
      return { path: "duplicate", outgoing: [], modelCalls: 0 };
    }
    if ((await this.ctx.storage.get<string>("phone")) !== input.phoneE164) {
      await this.ctx.storage.put("phone", input.phoneE164);
    }
    const keyBase = await keyBaseFor(input.inbound.providerMessageId);
    const handoffBefore = { since: state.handoffSince, userId: state.handoffUserId };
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
    const recorded = await this.record(outcome, input.correlationId, keyBase, started, log);
    if (!recorded && outcome.log?.handoff !== undefined) {
      // Nobody would be told: no human mode, and no "a person will reply" message.
      state.handoff = false;
      delete state.handoffSince;
      delete state.handoffUserId;
      outcome.outgoing = [fromTemplate("error.generic", state.locale, {})];
    }
    if (!recorded && outcome.log?.handoffEnded?.reason === "user_ended") {
      // Staff would never learn it ended (D-150): the handoff stays, and asking again retries it.
      state.handoff = true;
      if (handoffBefore.since !== undefined) state.handoffSince = handoffBefore.since;
      if (handoffBefore.userId !== undefined) state.handoffUserId = handoffBefore.userId;
      outcome.outgoing = [fromTemplate("error.generic", state.locale, {})];
    }
    // Sent before the state is stored: if a send fails, the event is retried and the turn runs
    // again (the queue's idempotency keys make a repeated send of the same reply a no-op).
    await this.send(input.phoneE164, input.correlationId, outcome.outgoing, keyBase, state.locale);
    state.recent = [...state.recent, input.inbound.providerMessageId].slice(-RECENT_IDS);
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + RETAIN_MS);
    log.info("turn", {
      path: outcome.path,
      modelCalls: outcome.modelCalls,
      sent: outcome.outgoing.length,
    });
    return outcome;
  }

  /**
   * The turn's log, its routes and any handoff event, in one transaction; then the outbox is
   * published. False when it could not be written (the turn still answers).
   */
  private async record(
    outcome: TurnOutcome,
    correlationId: string,
    keyBase: string,
    started: number,
    log: Logger,
  ): Promise<boolean> {
    const facts = outcome.log;
    if (facts === undefined) return true;
    let conversationId = await this.conversationId();
    const db = this.db();
    try {
      const sha = await promptSha256();
      const events = await db.transaction(async (tx) => {
        const at = new Date();
        // A new person on this number (D-135 item 3): the earlier one's row goes (with its logs
        // and routes), on every turn that knows the person, so a turn whose record failed is
        // caught up by the next; this conversation then gets a row of its own.
        if (
          facts.userId !== undefined &&
          (await detachEarlierOwner(tx, this.ctx.id.toString(), facts.userId))
        ) {
          conversationId = uuidv7();
        }
        // The row's id wins: after an alarm or a failed erase the DO may hold a newer one.
        const rowId = await touchConversation(tx, {
          id: conversationId,
          doKey: this.ctx.id.toString(),
          ...(facts.userId === undefined ? {} : { userId: facts.userId }),
          at,
        });
        if (rowId !== conversationId) {
          conversationId = rowId;
          await this.ctx.storage.put("conversationId", rowId);
        }
        await insertLog(tx, conversationId, {
          id: uuidv7(),
          at,
          path: outcome.path,
          promptVersion: PROMPT_VERSION,
          promptSha256: sha,
          ...(facts.model === undefined ? {} : { model: facts.model }),
          modelCalls: outcome.modelCalls,
          toolCalls: facts.tools,
          filterBlocks: facts.blocks,
          ...(outcome.modelCalls > 0
            ? { promptTokens: facts.promptTokens, completionTokens: facts.completionTokens }
            : {}),
          latencyMs: Date.now() - started,
        });
        for (const route of facts.routes) {
          await insertRoute(tx, { ...route, conversationId, at });
        }
        let written = 0;
        const actor = { kind: "agent" as const };
        if (facts.handoffEnded !== undefined) {
          await writeEvent(tx, outbox, agentOrchestratorEvents["handoff.ended"], {
            data: {
              userId: facts.handoffEnded.userId,
              conversationId,
              reason: facts.handoffEnded.reason,
            },
            actor,
            correlationId,
            idempotencyKey: `${keyBase}:handoff_ended`,
          });
          written++;
        }
        if (facts.handoff !== undefined) {
          await writeEvent(tx, outbox, agentOrchestratorEvents["handoff.requested"], {
            data: { userId: facts.handoff.userId, conversationId, reason: facts.handoff.reason },
            actor,
            correlationId,
            idempotencyKey: `${keyBase}:handoff`,
          });
          written++;
        }
        return written;
      });
      if (events > 0) {
        await publish(db, this.env as unknown as Record<string, unknown>).catch(() => {
          log.warn("outbox_publish_failed");
        });
      }
      return true;
    } catch (error) {
      log.warn("agent_log_failed", { errorType: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  }

  private async update(input: NotifyInput): Promise<NotifyResult> {
    const state = await this.ctx.storage.get<ConversationState>("state");
    const phone = await this.ctx.storage.get<string>("phone");
    if (state === undefined || phone === undefined) return "no_number";
    const mark = `ev:${input.event.id}`;
    if (state.recent.includes(mark)) return "duplicate";
    if (
      state.recent.includes(`cancelled:${input.event.refId}`) &&
      input.event.type === "order.cancelled"
    ) {
      return "duplicate";
    }
    // The number may have changed hands since (D-135 item 3): it must still be that person's.
    const user = servicesFrom(this.env).user;
    if (user === undefined) return "not_owner";
    const holder = await user
      .getByPhone({ phoneE164: phone }, { correlationId: input.event.correlationId })
      .catch((error: unknown) => {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
        throw error;
      });
    if (holder?.userId !== input.ownerId || holder.status === "closed") return "not_owner";
    // A booking's service and time zone, kept when our code texted its link (src/tools.ts).
    const kept = state.refs?.find((r) => r.refId === input.event.refId);
    const facts =
      input.facts === undefined
        ? undefined
        : {
            ...input.facts,
            ...(kept?.service === undefined ? {} : { service: kept.service }),
            ...(kept?.zone === undefined ? {} : { zone: kept.zone }),
          };
    const update = updateFor(input.event, facts, input.ref, Date.now(), state.locale);
    if (update === undefined) return "nothing_to_send";
    const message = fromTemplate(update.key, state.locale, update.vars);
    const keyBase = `ao-ev-${input.event.id}`;
    await this.send(phone, input.event.correlationId, [message], keyBase, state.locale);
    // Not added to the model's history: it carries vendor-written text (the store's name), which
    // would read as Dovo's own words; the model asks `track` for the status instead.
    state.seq += 1;
    state.recent = [...state.recent, mark].slice(-RECENT_IDS);
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + RETAIN_MS);
    return "sent";
  }

  /** Each reply as `message.send` to messaging-gateway's inbox, checked against the contract. */
  private async send(
    phoneE164: string,
    correlationId: string,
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
        correlationId,
        idempotencyKey: `${keyBase}:out${String(index)}`,
        actor: { kind: "agent" },
        data: {
          toE164: phoneE164,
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
