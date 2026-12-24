import type { Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { Deps, Email, Recipient, Which } from "../src/deps";
import { emailHasherFromConfig } from "../src/email-hash";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { MailRefused } from "../src/mailer";
import { createMemoryStore } from "./memory-store";

export const meta = () => ({ correlationId: uuidv7() });
export const START = Date.parse("2026-12-03T12:00:00.000Z");
export const MINUTE = 60_000;
export const DAY = 86_400_000;

/** Made-up keys, never real ones (docs/ENV.md: 32 to 512 printable characters). */
export const KEY_V1 = "a-made-up-email-hash-key-for-tests-v1-000000000";
export const KEY_V2 = "a-made-up-email-hash-key-for-tests-v2-000000000";

/** Everything the handlers need, in memory, with fakes that record what they were asked. */
export function setup(options: { newOrderAlerts?: boolean } = {}) {
  const flags = {
    newOrderAlerts: options.newOrderAlerts ?? true,
    pinResetEmail: false,
    readyPrompts: false,
  };
  let clock = START;
  const memory = createMemoryStore(() => clock);
  const lines: string[] = [];
  const sent: Email[] = [];
  const addressReads: { userId: string; which: Which; pendingId?: string; removed?: true }[] = [];
  const book = new Map<string, string>();
  const recipients = new Map<string, Recipient[]>();
  const issued: {
    phoneE164: string;
    staffId: string;
    refType?: string;
    refId?: string;
    idempotencyKey: string;
  }[] = [];
  const control = {
    mailFails: false,
    /** Email Service gave no clear answer (a timeout): it may have taken the email. */
    mailTimesOut: false,
    bookFails: false,
    blockedPhones: new Set<string>(),
    recipientsFail: false,
    tokensFail: false,
    /** While set, auth-security answers only once this resolves (a Worker stopped half way). */
    tokensWait: undefined as Promise<undefined> | undefined,
  };
  /** Another service asked while a database connection is held (D-227): the test fails. */
  const heldCall = (service: string) =>
    memory.held() ? Promise.reject(new Error(`${service} asked inside a transaction`)) : undefined;
  const deps: Deps = {
    flags,
    store: memory.store,
    now: () => clock,
    logger: (correlationId) =>
      createLogger({ service: "notification-service", correlationId, sink: (l) => lines.push(l) }),
    hasher: emailHasherFromConfig({ EMAIL_HASH_KEY_V1: KEY_V1, EMAIL_HASH_KEY_V2: KEY_V2 }),
    mailer: {
      send(email) {
        if (control.mailFails) return Promise.reject(new MailRefused("E_RATE_LIMIT_EXCEEDED"));
        if (control.mailTimesOut) return Promise.reject(new Error("timed out"));
        sent.push(email);
        return Promise.resolve({ messageId: `m-${String(sent.length)}@heydovo.com` });
      },
    },
    addresses: {
      get(request) {
        addressReads.push(request);
        if (control.bookFails) return Promise.reject(new Error("user-service down"));
        const slot = `${request.userId}:${request.which}:${request.pendingId ?? ""}:${request.removed === true ? "r" : ""}`;
        return Promise.resolve(book.get(slot));
      },
    },
    recipients: {
      list(locationId) {
        if (control.recipientsFail) return Promise.reject(new Error("vendor-service down"));
        return heldCall("vendor-service") ?? Promise.resolve(recipients.get(locationId) ?? []);
      },
    },
    actions: {
      async issue(request) {
        await heldCall("auth-security");
        // auth-security refuses a ref without its type, or a type without its ref.
        const ref = request as { refType?: string; refId?: string };
        if ((ref.refType === undefined) !== (ref.refId === undefined)) {
          throw Object.assign(new Error("refused"), { code: "VALIDATION_FAILED" });
        }
        if (control.blockedPhones.has(request.phoneE164)) return "blocked";
        if (control.tokensFail) throw new Error("auth-security down");
        issued.push(request);
        const buttonToken = `tok${String(issued.length).padStart(20, "0")}`;
        await control.tokensWait;
        return { buttonToken };
      },
    },
    links: { create: () => Promise.reject(new Error("no secure links in the unit tests")) },
    push: undefined,
  };
  const h = createHandlers(deps);
  return {
    h,
    deps,
    state: memory.state,
    faults: memory.faults,
    locks: memory.locks,
    lines,
    sent,
    addressReads,
    issued,
    control,
    flags,
    recipients,
    /** Puts an address in the fake user-service. */
    address(
      userId: string,
      which: Which,
      email: string,
      options: { pendingId?: string; removed?: true } = {},
    ) {
      book.set(
        `${userId}:${which}:${options.pendingId ?? ""}:${options.removed === true ? "r" : ""}`,
        email,
      );
    },
    advance(ms: number) {
      clock += ms;
    },
    now: () => clock,
  };
}

/** An envelope as the producer would send it, through the contract. */
export function envelope<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
  now = START,
): Envelope {
  return buildEnvelope(
    def,
    {
      data,
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `test-${uuidv7()}`,
    },
    () => now,
  );
}
