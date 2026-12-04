import { USER_AGENT_ENTRYPOINT, userServiceMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * agent-orchestrator's entrypoint (D-128 item 2) over a real service binding to user-service's
 * real Worker (its Wrangler bundle), against Postgres as `svc_user_app` under RLS, through the
 * packages/sdk client agent-orchestrator builds. Seeded as the superuser (tests only, D-126): the
 * verified condition's pieces (they arrive by events and the setup page, on no AgentApi method),
 * a linked BSUID, saved addresses (over this binding addAddress cannot save yet: the bundle has no
 * Mapbox token and the served area waits for admin-service, step 19; test/integration/
 * add-address.test.ts saves one against the same database)
 * and a freeze.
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

const agent = () =>
  createRpcClient(userServiceMethods, bindings.AGENT_API, {
    caller: "agent-orchestrator",
    methods: USER_AGENT_ENTRYPOINT.methods,
    sleep: () => Promise.resolve(),
  });
const call = () => ({ correlationId: uuidv7() });
const key = (label = "it") => `${label}-${uuidv7()}`;

/** A fresh, made-up Winnipeg number (555 exchange) per test. */
/** Distinct within a run: a per-run random block of 1,000 numbers, then a counter. */
let next = Math.floor(Math.random() * 9) * 1_000;
const phone = () => `+1204555${String(next++).padStart(4, "0")}`;

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error("expected a refusal");
}

const outbox = (type: string, userId: string) =>
  sql<{ data: Record<string, unknown> }>(
    "select envelope->'data' as data from users.outbox where type = $1 and envelope->'data'->>'userId' = $2",
    [type, userId],
  );

/** The verified condition's pieces as events and the setup page leave them (D-079, D-105). */
const verify = (userId: string) =>
  sql(
    `update users.users set phone_verified_at = now(), pin_set_at = now(), email_saved_at = now(),
       verified_at = now(), status = 'active', onboarding_step = 'VERIFIED' where id = $1`,
    [userId],
  );

async function seedAddress(userId: string, isDefault: boolean): Promise<string> {
  const id = uuidv7();
  await sql(
    `insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
       values ($1, $2, '100 Main St', 'Winnipeg', 'MB', 'R3C 1A1',
         'SRID=4326;POINT(-97.1384 49.8951)', $3)`,
    [id, userId, isDefault],
  );
  return id;
}

describe.skipIf(setup.skip !== undefined)(
  `AgentApi over a real binding, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("creates a pending user once, finds it by phone, and announces it without the number", async () => {
      const a = agent();
      const number = phone();
      const k = key();
      const first = await a.createPending({ phoneE164: number, idempotencyKey: k }, call());
      expect(first).toMatchObject({
        created: true,
        user: { phoneE164: number, status: "pending" },
      });
      // The same key answers the same; another key finds the same user.
      await expect(
        a.createPending({ phoneE164: number, idempotencyKey: k }, call()),
      ).resolves.toEqual(first);
      const again = await a.createPending({ phoneE164: number, idempotencyKey: key() }, call());
      expect(again).toMatchObject({ created: false, user: { userId: first.user.userId } });
      await expect(a.getByPhone({ phoneE164: number }, call())).resolves.toMatchObject({
        userId: first.user.userId,
      });
      const registered = await outbox("user.registered", first.user.userId);
      expect(registered).toHaveLength(1);
      expect(JSON.stringify(registered)).not.toContain(number.slice(1));
      expect(await refusal(a.getByPhone({ phoneE164: phone() }, call()))).toBe("NOT_FOUND");
    });

    it("answers a BSUID only once it is linked", async () => {
      const a = agent();
      const bsuid = `CA.${uuidv7()}`;
      const { user } = await a.createPending({ bsuid, idempotencyKey: key() }, call());
      expect(await refusal(a.getByBsuid({ bsuid }, call()))).toBe("NOT_FOUND");
      // As auth.phone_verified links it (src/events.ts).
      await sql("update users.users set pending_bsuid = null where id = $1", [user.userId]);
      await sql("insert into users.whatsapp_identities (bsuid, user_id) values ($1, $2)", [
        bsuid,
        user.userId,
      ]);
      await expect(a.getByBsuid({ bsuid }, call())).resolves.toMatchObject({
        userId: user.userId,
      });
    });

    it("onboarding moves forward, and ACTIVE needs verification and a first name (D-129)", async () => {
      const a = agent();
      const { user } = await a.createPending({ phoneE164: phone(), idempotencyKey: key() }, call());
      const userId = user.userId;
      await a.setOnboardingStep(
        { userId, step: "NAME", data: { language: "fr" }, idempotencyKey: key() },
        call(),
      );
      await expect(a.getOnboarding({ userId }, call())).resolves.toMatchObject({
        step: "NAME",
        data: { language: "fr" },
      });
      for (const step of ["LANGUAGE", "VERIFIED", "ACTIVE"] as const) {
        expect(
          await refusal(a.setOnboardingStep({ userId, step, idempotencyKey: key() }, call())),
        ).toBe("INVALID_TRANSITION");
      }
      await verify(userId);
      // Verified, but no first name yet (and a blank one is no name): not ACTIVE.
      expect(
        await refusal(a.updateProfile({ userId, firstName: "  ", idempotencyKey: key() }, call())),
      ).toBe("VALIDATION_FAILED");
      expect(
        await refusal(
          a.setOnboardingStep({ userId, step: "ACTIVE", idempotencyKey: key() }, call()),
        ),
      ).toBe("INVALID_TRANSITION");
      const profile = await a.updateProfile(
        { userId, firstName: "Ada", language: "fr", idempotencyKey: key() },
        call(),
      );
      expect(profile).toMatchObject({ firstName: "Ada", language: "fr" });
      expect((await outbox("user.updated", userId)).map((r) => r.data["changedFields"])).toEqual([
        ["firstName", "language"],
      ]);
      await expect(
        a.setOnboardingStep({ userId, step: "ACTIVE", idempotencyKey: key() }, call()),
      ).resolves.toMatchObject({ step: "ACTIVE" });
    });

    it("an older account already ACTIVE without a name keeps working (D-129: asked at a summary)", async () => {
      const a = agent();
      const { user } = await a.createPending({ phoneE164: phone(), idempotencyKey: key() }, call());
      await verify(user.userId);
      await sql("update users.users set onboarding_step = 'ACTIVE' where id = $1", [user.userId]);
      await expect(
        a.setOnboardingStep(
          { userId: user.userId, step: "ACTIVE", data: { language: "en" }, idempotencyKey: key() },
          call(),
        ),
      ).resolves.toMatchObject({ step: "ACTIVE" });
    });

    it("lists addresses, moves the default, and refuses address and profile changes while Frozen", async () => {
      const a = agent();
      const { user } = await a.createPending({ phoneE164: phone(), idempotencyKey: key() }, call());
      const userId = user.userId;
      // No Mapbox token in the bundle (and no served area until step 19): fails closed.
      expect(
        await refusal(
          a.addAddress(
            {
              userId,
              address: {
                line1: "100 Main St",
                city: "Winnipeg",
                province: "MB",
                postalCode: "R3C 1A1",
                country: "CA",
              },
              idempotencyKey: key(),
            },
            call(),
          ),
        ),
      ).toBe("UNAVAILABLE");
      const home = await seedAddress(userId, true);
      const work = await seedAddress(userId, false);
      const listed = await a.listAddresses({ userId }, call());
      expect(listed.items.map((i) => [i.addressId, i.isDefault])).toEqual([
        [home, true],
        [work, false],
      ]);
      await a.setDefaultAddress({ userId, addressId: work, idempotencyKey: key() }, call());
      const after = await a.listAddresses({ userId }, call());
      expect(after.items.filter((i) => i.isDefault).map((i) => i.addressId)).toEqual([work]);
      // Another user's address is not this user's to choose (the handler's own filter; pgTAP 19 proves the RLS).
      const other = await a.createPending({ phoneE164: phone(), idempotencyKey: key() }, call());
      expect(
        await refusal(
          a.setDefaultAddress(
            { userId: other.user.userId, addressId: home, idempotencyKey: key() },
            call(),
          ),
        ),
      ).toBe("NOT_FOUND");
      await sql("update users.users set frozen_count = 1 where id = $1", [userId]);
      expect(
        await refusal(
          a.setDefaultAddress({ userId, addressId: home, idempotencyKey: key() }, call()),
        ),
      ).toBe("ACCOUNT_FROZEN");
      expect(
        await refusal(a.updateProfile({ userId, firstName: "Eve", idempotencyKey: key() }, call())),
      ).toBe("ACCOUNT_FROZEN");
    });

    it("exposes nothing else over the binding", async () => {
      const raw = bindings.AGENT_API;
      const others = Object.keys(userServiceMethods).filter(
        (m) => !(USER_AGENT_ENTRYPOINT.methods as readonly string[]).includes(m),
      );
      expect(others.length).toBeGreaterThan(0);
      for (const method of others) {
        await expect(
          (async () => {
            const fn = raw[method];
            if (fn === undefined) throw new Error("the binding is not an RPC stub");
            return await fn({ userId: uuidv7() }, call());
          })(),
          method,
        ).rejects.toThrow(/does not implement/);
      }
    });
  },
);
