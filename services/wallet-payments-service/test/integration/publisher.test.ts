import { privacyEvents, walletPaymentsEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresDb, postgresStore, withActor } from "../../src/db";
import { SYSTEM } from "../../src/deps";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { LANE_BINDINGS, publish } from "../../src/publisher";
import type { Integration } from "./global-setup";

/**
 * The outbox publisher for real (D-126): events written by the wallet's own store into
 * `wallet.outbox` on the real Postgres as `svc_wallet_app` (RLS applied), flushed by the sdk's
 * Postgres outbox into the real local Queues of wrangler.jsonc (Miniflare's producer bindings,
 * each wrapped only to record where a message went). Made-up ids.
 */

const setup: Integration = inject("integration");

if (setup.skip !== undefined) {
  describe("the outbox publisher on real Postgres and Queues", () => {
    it.skip(`not run: ${setup.skip}`, () => undefined);
  });
}

describe.skipIf(setup.skip !== undefined)(
  "the outbox publisher on real Postgres and Queues",
  () => {
    if (setup.skip !== undefined) return;
    const bindings = env as unknown as Record<string, unknown> & { HYPERDRIVE: Hyperdrive };
    const connect = hyperdriveConnect(bindings.HYPERDRIVE);
    const db = postgresDb(connect);
    const log = createLogger({
      service: "wallet-payments-service",
      correlationId: uuidv7(),
      sink: () => undefined,
    });

    /** The real producer bindings, recording each message's queue binding and envelope id. */
    const recorded = (leaveOut?: string) => {
      const sent: [string, string][] = [];
      const wrapped: Record<string, unknown> = {};
      for (const name of [...Object.values(LANE_BINDINGS), "TO_USER_SERVICE"]) {
        if (name === leaveOut) continue;
        const queue = bindings[name] as Queue;
        wrapped[name] = {
          send: async (body: { id: string }) => {
            await queue.send(body);
            sent.push([name, body.id]);
          },
        };
      }
      return { sent, wrapped };
    };

    /** Written as the wallet writes events (src/deps.ts `emit`): one checked envelope, in a transaction. */
    const write = async (def: EventDef, data: unknown): Promise<string> => {
      const envelope = buildEnvelope(def, {
        data,
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
        actor: { kind: "system" },
      });
      await postgresStore(connect).tx(SYSTEM, (tx) => tx.writeEvent(envelope), "write");
      return envelope.id;
    };

    const row = (id: string) =>
      withActor(connect, SYSTEM, async (q) => {
        const r = await q.query("select attempts, last_error from wallet.outbox where id = $1", [
          id,
        ]);
        return r.rows[0] as { attempts: number; last_error: string | null } | undefined;
      });

    it("sends a payment to order-booking's and the agent's lanes once, the erasure answer to user-service's inbox", async () => {
      const payment = await write(walletPaymentsEvents["payment.succeeded"], {
        userId: uuidv7(),
        refType: "order",
        refId: uuidv7(),
        amountCents: 2599,
        method: "link",
      });
      const erasure = await write(privacyEvents["privacy.erasure_completed"], {
        userId: uuidv7(),
        service: "wallet-payments-service",
      });
      const q = recorded();
      await publish(db, q.wrapped, log);
      expect(q.sent.filter(([, id]) => id === payment)).toEqual([
        ["LANE_ORDER_BOOKING", payment],
        ["LANE_AGENT_ORCHESTRATOR", payment],
      ]);
      expect(q.sent.filter(([, id]) => id === erasure)).toEqual([["TO_USER_SERVICE", erasure]]);
      expect(await row(payment)).toBeUndefined();
      expect(await row(erasure)).toBeUndefined();
      // Sent once: a second run finds nothing of these.
      const again = recorded();
      await publish(db, again.wrapped, log);
      expect(again.sent.filter(([, id]) => id === payment || id === erasure)).toEqual([]);
    });

    it("keeps an event whose lane is not bound, with only an error code, and sends it once it is due and bound", async () => {
      const hold = await write(walletPaymentsEvents["hold.created"], {
        holdId: uuidv7(),
        userId: uuidv7(),
        refType: "order",
        refId: uuidv7(),
        amountCents: 1250,
      });
      const missing = recorded("LANE_ANALYTICS");
      await publish(db, missing.wrapped, log);
      expect(missing.sent.filter(([, id]) => id === hold)).toEqual([]);
      expect(await row(hold)).toEqual({ attempts: 1, last_error: "NO_ROUTE" });
      // Made due now (the backoff passed), then sent with every lane bound.
      await withActor(
        connect,
        SYSTEM,
        (q) => q.query("update wallet.outbox set available_at = now() where id = $1", [hold]),
        "write",
      );
      const q = recorded();
      await publish(db, q.wrapped, log);
      expect(q.sent.filter(([, id]) => id === hold)).toEqual([
        ["LANE_ORDER_BOOKING", hold],
        ["LANE_ANALYTICS", hold],
      ]);
      expect(await row(hold)).toBeUndefined();
    });
  },
);
