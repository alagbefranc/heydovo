import type { EventDef } from "@heydovo/contracts";
import { authSecurityEvents, USER_AGENT_ENTRYPOINT, userServiceMethods } from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import type { z } from "zod";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * The Worker's queue consumer (src/index.ts `queue`, called in-process with the test Worker's env) against Postgres as `svc_user_app` (D-126):
 * auth-security's `auth.phone_verified` and `pin.set` on its private lane mark a pending user
 * verified (the staging bug of 2026-12-05: no consumer, so the account stayed unverified); the same
 * events on the ordinary inbox are refused (D-058) and change nothing. Seeded as the superuser
 * (tests only): the consents and the saved email, which arrive on no queue.
 */

const setup: Integration = inject("integration");

interface Bindings {
  AGENT_API: RpcStub & Fetcher;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as Bindings;

async function sql<Row = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as Row[];
  } finally {
    await client.end();
  }
}

const key = (label = "it") => `${label}-${uuidv7()}`;
let next = 5_000 + Math.floor(Math.random() * 4) * 1_000;
const phone = () => `+1204555${String(next++).padStart(4, "0")}`;

async function pendingUser(phoneE164: string): Promise<string> {
  const agent = createRpcClient(userServiceMethods, bindings.AGENT_API, {
    caller: "agent-orchestrator",
    methods: USER_AGENT_ENTRYPOINT.methods,
    sleep: () => Promise.resolve(),
  });
  const { user } = await agent.createPending(
    { phoneE164, idempotencyKey: key() },
    { correlationId: uuidv7() },
  );
  // What the setup page leaves: terms and privacy granted, an email saved.
  for (const kind of ["terms", "privacy"]) {
    await sql(
      `insert into users.consents (id, user_id, kind, version, granted, method)
       values ($1, $2, $3, 'v1', true, 'web')`,
      [uuidv7(), user.userId, kind],
    );
  }
  await sql("update users.users set email_saved_at = now() where id = $1", [user.userId]);
  return user.userId;
}

const body = <Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
) =>
  JSON.parse(
    JSON.stringify(
      buildEnvelope(
        def,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
        Date.now,
      ),
    ),
  ) as unknown;

async function deliver(queue: string, bodies: unknown[]) {
  const batch = createMessageBatch(
    queue,
    bodies.map((b, i) => ({ id: `m${String(i)}`, timestamp: Date.now(), attempts: 1, body: b })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

const state = async (userId: string) =>
  (
    await sql<{ verified: boolean; phone: boolean; pin: boolean; step: string; status: string }>(
      `select verified_at is not null as verified, phone_verified_at is not null as phone,
         pin_set_at is not null as pin, onboarding_step as step, status
       from users.users where id = $1`,
      [userId],
    )
  )[0];

describe.skipIf(setup.skip !== undefined)("the queue consumer (D-058, D-126)", () => {
  it("auth.phone_verified and pin.set on the auth-security lane verify a pending user, once", async () => {
    const number = phone();
    const userId = await pendingUser(number);
    const events = [
      body(authSecurityEvents["auth.phone_verified"], { userId, phoneE164: number }),
      body(authSecurityEvents["pin.set"], { userId }),
    ];
    const result = await deliver("heydovo-local-user-service-from-auth-security", events);
    expect(result.explicitAcks).toEqual(["m0", "m1"]);
    expect(result.retryMessages).toEqual([]);
    expect(await state(userId)).toEqual({
      verified: true,
      phone: true,
      pin: true,
      step: "VERIFIED",
      status: "active",
    });
    // Redelivered: acked, applied once (processed_events), one user.verified.
    const again = await deliver("heydovo-local-user-service-from-auth-security", events);
    expect(again.explicitAcks).toEqual(["m0", "m1"]);
    const verified = await sql(
      "select 1 from users.outbox where type = 'user.verified' and envelope->'data'->>'userId' = $1",
      [userId],
    );
    expect(verified).toHaveLength(1);
  });

  it("the same events on the ordinary inbox are retried and change nothing", async () => {
    const number = phone();
    const userId = await pendingUser(number);
    const result = await deliver("heydovo-local-user-service", [
      body(authSecurityEvents["auth.phone_verified"], { userId, phoneE164: number }),
      body(authSecurityEvents["pin.set"], { userId }),
    ]);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m0", "m1"]);
    expect(await state(userId)).toMatchObject({ verified: false, phone: false, pin: false });
  });
});
