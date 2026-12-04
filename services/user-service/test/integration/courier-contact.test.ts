import {
  USER_AGENT_ENTRYPOINT,
  USER_ORDER_BOOKING_ENTRYPOINT,
  userServiceMethods,
} from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * order-booking's entrypoint (D-131 item 1) over a real service binding to user-service's real
 * Worker (its Wrangler bundle), against Postgres as `svc_user_app` under RLS, through the
 * packages/sdk client order-booking builds. Users are made over AGENT_API; a blank name and a
 * closing are seeded as the superuser (tests only, D-126): no method writes either.
 */

const setup: Integration = inject("integration");

interface Bindings {
  AGENT_API: RpcStub & Fetcher;
  ORDER_BOOKING_API: RpcStub & Fetcher;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as Bindings;

async function sql(text: string, values: unknown[] = []): Promise<void> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query(text, values);
  } finally {
    await client.end();
  }
}

const agent = () =>
  createRpcClient(userServiceMethods, bindings.AGENT_API, {
    caller: "agent-orchestrator",
    methods: USER_AGENT_ENTRYPOINT.methods,
    sleep: () => Promise.resolve(),
  });
const orders = () =>
  createRpcClient(userServiceMethods, bindings.ORDER_BOOKING_API, {
    caller: "order-booking-service",
    methods: USER_ORDER_BOOKING_ENTRYPOINT.methods,
    sleep: () => Promise.resolve(),
  });
const call = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;

/** A made-up Winnipeg number (555 exchange), distinct within a run. */
let next = 9_000 + Math.floor(Math.random() * 900);
const phone = () => `+1204555${String(next++).padStart(4, "0")}`;

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error("expected a refusal");
}

async function pending(phoneE164: string): Promise<string> {
  const out = await agent().createPending({ phoneE164, idempotencyKey: key() }, call());
  return out.user.userId;
}

describe.skipIf(setup.skip !== undefined)(
  `OrderBookingApi over a real binding, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("answers the first name and phone only, the name absent when missing or blank", async () => {
      const number = phone();
      const userId = await pending(number);
      await expect(orders().getCourierContact({ userId }, call())).resolves.toEqual({
        phoneE164: number,
      });
      await agent().updateProfile({ userId, firstName: "Ama", idempotencyKey: key() }, call());
      await expect(orders().getCourierContact({ userId }, call())).resolves.toEqual({
        firstName: "Ama",
        phoneE164: number,
      });
      await sql("update users.users set first_name = '   ' where id = $1", [userId]);
      await expect(orders().getCourierContact({ userId }, call())).resolves.toEqual({
        phoneE164: number,
      });
    });

    it("is NOT_FOUND for an unknown user, one known only by BSUID, and a closed one", async () => {
      const o = orders();
      expect(await refusal(o.getCourierContact({ userId: uuidv7() }, call()))).toBe("NOT_FOUND");
      const bsuid = await agent().createPending(
        { bsuid: `CA.it${uuidv7().replaceAll("-", "")}`, idempotencyKey: key() },
        call(),
      );
      expect(await refusal(o.getCourierContact({ userId: bsuid.user.userId }, call()))).toBe(
        "NOT_FOUND",
      );
      const userId = await pending(phone());
      await sql(
        "update users.users set status = 'closed', closed_at = now(), close_mode = 'delete' where id = $1",
        [userId],
      );
      expect(await refusal(o.getCourierContact({ userId }, call()))).toBe("NOT_FOUND");
    });
  },
);
