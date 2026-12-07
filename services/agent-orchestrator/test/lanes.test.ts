import { authSecurityEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import handler from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { onItsQueue } from "../src/lanes";
import { received } from "./helpers";
import wrangler from "../wrangler.jsonc?raw";

/**
 * D-058: auth-security and the wallet publish this service's events only to its private lanes
 * (`-from-auth-security`, `-from-wallet`, private-lanes.json), which only they can send to. An event
 * only one of them produces is taken only from its lane, and a lane carries nothing else; anything
 * on the wrong queue is retried into the dead-letter queue, never acted on.
 */

const worker = handler as ExportedHandler<Env>;
const INBOX = "heydovo-local-agent-orchestrator";
const FROM_AUTH = "heydovo-local-agent-orchestrator-from-auth-security";
const FROM_WALLET = "heydovo-local-agent-orchestrator-from-wallet";
const USER = "0193a4b2-0000-7000-8000-0000000000a1";
const ORDER = "0193a4b2-0000-7000-8000-0000000000d1";

const at = (msAgo: number) => () => Date.now() - msAgo;

const pinLocked = (msAgo = 0) =>
  buildEnvelope(
    authSecurityEvents["pin.locked"],
    {
      data: { userId: USER, attemptsLeft: 0 },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `test-${uuidv7()}`,
    } as never,
    at(msAgo),
  );

const pinReset = (msAgo = 0) =>
  buildEnvelope(
    authSecurityEvents["pin.reset"],
    {
      data: { userId: USER, spendHoldUntil: new Date(Date.now() + 86_400_000).toISOString() },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `test-${uuidv7()}`,
    } as never,
    at(msAgo),
  );

const paymentFailed = (data: Record<string, unknown> = {}, msAgo = 0) =>
  buildEnvelope(
    walletPaymentsEvents["payment.failed"],
    {
      data: {
        userId: USER,
        refType: "order",
        refId: ORDER,
        amountCents: 3447,
        method: "link",
        reasonCode: "too_many_declines",
        ...data,
      },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `test-${uuidv7()}`,
    } as never,
    at(msAgo),
  );

const userVerified = (msAgo = 0) =>
  buildEnvelope(
    userServiceEvents["user.verified"],
    {
      data: { userId: USER, verifiedAt: new Date(Date.now() - msAgo).toISOString() },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `test-${uuidv7()}`,
    } as never,
    at(msAgo),
  );

const refundIssued = () =>
  buildEnvelope(
    walletPaymentsEvents["refund.issued"],
    {
      data: {
        refundId: uuidv7(),
        userId: USER,
        refType: "order",
        refId: ORDER,
        amountCents: 899,
        destination: "card",
        reasonKind: "item_issue",
      },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `test-${uuidv7()}`,
    } as never,
    () => Date.now(),
  );

/**
 * One message through the Worker's queue handler on `queue`: what was acked and retried, with the
 * retry's delay (the pool's `getQueueResult` does not report `delaySeconds`, so the batch is built
 * here, as messaging-gateway's test/worker.test.ts does).
 */
async function deliver(queue: string, body: unknown, attempts = 1, over: Partial<Env> = {}) {
  const acked: string[] = [];
  const retried: { id: string; delay: number | undefined }[] = [];
  const message = {
    id: "1",
    timestamp: new Date(),
    attempts,
    body: JSON.parse(JSON.stringify(body)) as unknown,
    ack: () => acked.push("1"),
    retry: (options?: QueueRetryOptions) => retried.push({ id: "1", delay: options?.delaySeconds }),
  };
  const batch = {
    queue,
    messages: [message],
    ackAll: () => acked.push("all"),
    retryAll: (options?: QueueRetryOptions) =>
      retried.push({ id: "all", delay: options?.delaySeconds }),
  };
  const ctx = createExecutionContext();
  await worker.queue?.(batch as unknown as MessageBatch, { ...env, ...over }, ctx);
  await waitOnExecutionContext(ctx);
  return { acked, retried };
}

describe("D-058: each private lane carries only its own sender's events (src/lanes.ts)", () => {
  it("an event only auth-security publishes is taken from its lane alone", () => {
    expect(onItsQueue(FROM_AUTH, pinLocked())).toBe(true);
    expect(onItsQueue(FROM_AUTH, pinReset())).toBe(true);
    expect(onItsQueue(INBOX, pinLocked())).toBe(false);
    expect(onItsQueue(FROM_WALLET, pinLocked())).toBe(false);
    expect(onItsQueue("heydovo-staging-agent-orchestrator-from-auth-security", pinReset())).toBe(
      true,
    );
  });

  it("an event only the wallet publishes is taken from its lane alone", () => {
    expect(onItsQueue(FROM_WALLET, paymentFailed())).toBe(true);
    expect(onItsQueue(FROM_WALLET, refundIssued())).toBe(true);
    expect(onItsQueue(INBOX, paymentFailed())).toBe(false);
    expect(onItsQueue(INBOX, refundIssued())).toBe(false);
    expect(onItsQueue(FROM_AUTH, refundIssued())).toBe(false);
  });

  it("anyone else's event, a type no contract names and a body with no type belong on the inbox", () => {
    for (const body of [received(), { type: "not.a.type" }, { data: {} }, null, "text"]) {
      expect(onItsQueue(INBOX, body)).toBe(true);
      expect(onItsQueue(FROM_AUTH, body)).toBe(false);
      expect(onItsQueue(FROM_WALLET, body)).toBe(false);
    }
  });

  it("wrangler.jsonc consumes both lanes, local and staging, into the inbox's own dead-letter queue", () => {
    for (const envName of ["local", "staging"]) {
      for (const lane of ["from-auth-security", "from-wallet"]) {
        const block = new RegExp(
          `"queue": "heydovo-${envName}-agent-orchestrator-${lane}",\\s*"max_batch_size": 10,\\s*"max_retries": 4,\\s*"dead_letter_queue": "heydovo-${envName}-agent-orchestrator-dlq"`,
        );
        expect(wrangler).toMatch(block);
      }
    }
  });
});

describe("the queue handler applies the lane rule before anything else", () => {
  it("a PIN event on the inbox and an inbox event on a lane are retried, never acted on", async () => {
    expect(await deliver(INBOX, pinLocked())).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 30 }],
    });
    expect(await deliver(INBOX, refundIssued())).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 30 }],
    });
    expect(await deliver(FROM_WALLET, received())).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 30 }],
    });
    // Even user.closed, which runs whatever the flag says, is never taken from a lane.
    expect(await deliver(FROM_AUTH, { type: "user.closed", data: {} })).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 30 }],
    });
  });

  it("D-158 item 4: a PIN or payment event over 30 minutes old is acked and nothing is sent", async () => {
    // Acked before any lookup: the database here is a closed port, which would be a retry.
    expect((await deliver(FROM_AUTH, pinLocked(31 * 60_000))).acked).toEqual(["1"]);
    expect((await deliver(FROM_AUTH, pinReset(31 * 60_000))).acked).toEqual(["1"]);
    expect((await deliver(FROM_WALLET, paymentFailed({}, 31 * 60_000))).acked).toEqual(["1"]);
    // Under 30 minutes it goes on to the lookup (the closed port: retried).
    expect((await deliver(FROM_AUTH, pinLocked(29 * 60_000))).retried).toHaveLength(1);
    expect((await deliver(FROM_WALLET, paymentFailed({}, 29 * 60_000))).retried).toHaveLength(1);
  });

  it("a lane event whose handling fails is retried 60 s apart (about 4 minutes over its 5 deliveries), so a short outage does not lose a PIN text", async () => {
    // The database here is a closed port: the lookup throws.
    expect(await deliver(FROM_AUTH, pinLocked())).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 60 }],
    });
    expect(await deliver(FROM_WALLET, paymentFailed())).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 60 }],
    });
  });

  it("an event that goes stale while it waits on retries is logged as an error: its person was never told", async () => {
    const logs = vi.spyOn(console, "log");
    const lines = () => logs.mock.calls.map((call) => String(call[0])).join("\n");
    expect((await deliver(FROM_AUTH, pinLocked(31 * 60_000), 1)).acked).toEqual(["1"]);
    expect(lines()).toMatch(/"level":"info","message":"event_stale"/);
    expect(lines()).not.toMatch(/event_stale_after_retry/);
    expect((await deliver(FROM_AUTH, pinLocked(31 * 60_000), 2)).acked).toEqual(["1"]);
    expect((await deliver(FROM_WALLET, paymentFailed({}, 31 * 60_000), 3)).acked).toEqual(["1"]);
    expect(lines().match(/"level":"error","message":"event_stale_after_retry"/g)).toHaveLength(2);
    logs.mockRestore();
  });

  it("the last delivery of an event whose handling fails is logged as dead-lettered", async () => {
    const logs = vi.spyOn(console, "log");
    expect(await deliver(FROM_AUTH, pinLocked(), 5)).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 60 }],
    });
    expect(logs.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(
      /"type":"pin.locked","level":"error","message":"event_dead_lettered"/,
    );
    logs.mockRestore();
  });

  it("payment.failed for a booking or a wallet payment is acked with nothing sent (order-booking fails neither)", async () => {
    expect((await deliver(FROM_WALLET, paymentFailed({ refType: "booking" }))).acked).toEqual([
      "1",
    ]);
    expect((await deliver(FROM_WALLET, paymentFailed({ method: "wallet" }))).acked).toEqual(["1"]);
  });

  it("with the flag off a lane's event is acked and nothing is sent", async () => {
    const off = { AGENT_ENABLED: "false" } as Partial<Env>;
    expect((await deliver(FROM_AUTH, pinLocked(), 1, off)).acked).toEqual(["1"]);
    expect((await deliver(FROM_WALLET, paymentFailed(), 1, off)).acked).toEqual(["1"]);
  });

  it("an event that breaks its contract on its own lane is acked, never retried into a loop", async () => {
    expect((await deliver(FROM_AUTH, { ...pinLocked(), data: { userId: "x" } })).acked).toEqual([
      "1",
    ]);
  });

  it("a lane event this service does not act on yet is acked (payment.succeeded)", async () => {
    const succeeded = buildEnvelope(
      walletPaymentsEvents["payment.succeeded"],
      {
        data: {
          userId: USER,
          refType: "order",
          refId: ORDER,
          amountCents: 3447,
          method: "link",
        },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `test-${uuidv7()}`,
      } as never,
      () => Date.now(),
    );
    expect((await deliver(FROM_WALLET, succeeded)).acked).toEqual(["1"]);
  });
});

describe("user.verified: the Vault offer right after sign-up (D-158 items 1 and 2)", () => {
  const on = { VAULT_ENABLED: "true" } as Partial<Env>;

  it("taken from the inbox only (user-service publishes no lane of ours)", async () => {
    expect(await deliver(FROM_AUTH, userVerified(), 1, on)).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 30 }],
    });
  });

  it("VAULT_ENABLED off, the agent off, or over 30 minutes old: acked, nothing offered", async () => {
    expect((await deliver(INBOX, userVerified(), 1, { VAULT_ENABLED: "false" })).acked).toEqual([
      "1",
    ]);
    expect(
      (await deliver(INBOX, userVerified(), 1, { ...on, AGENT_ENABLED: "false" })).acked,
    ).toEqual(["1"]);
    expect((await deliver(INBOX, userVerified(31 * 60_000), 1, on)).acked).toEqual(["1"]);
    // An event that breaks its contract: acked, never retried into a loop.
    expect(
      (await deliver(INBOX, { ...userVerified(), data: { userId: "x" } }, 1, on)).acked,
    ).toEqual(["1"]);
  });

  it("on and fresh, it goes on to find the person's conversations (the closed port here: retried 10 s apart, the inbox's)", async () => {
    expect(await deliver(INBOX, userVerified(), 1, on)).toEqual({
      acked: [],
      retried: [{ id: "1", delay: 10 }],
    });
  });
});
