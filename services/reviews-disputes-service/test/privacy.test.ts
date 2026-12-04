import { userServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { CHARGEBACK_WINDOW_MS, evidenceCutoff } from "../src/jobs";
import { uuidv7 } from "../src/lib/ids";
import { approval, DAY, key, meta, order, setup, staff, USER } from "./helpers";
import type { T } from "./helpers";

const openWithPhoto = async (t: T) => {
  const orderId = await order(t);
  const photo = t.photo("order", orderId);
  const out = (await t.h.openDispute(
    {
      userId: USER,
      refType: "order",
      refId: orderId,
      reason: "damaged",
      description: "Crushed eggs",
      evidenceKeys: [photo],
      idempotencyKey: key(),
    },
    meta(),
  )) as { disputeId: string };
  return { orderId, disputeId: out.disputeId, photo };
};

const decide = (t: T, disputeId: string) =>
  t.h.resolveDispute(
    {
      disputeId,
      outcome: "partial_refund",
      refundCents: 600,
      liable: "vendor",
      note: "Eggs",
      actor: staff("finance"),
      approvalIds: [approval(1)],
      idempotencyKey: key(),
    },
    meta(),
  );

const close = (t: T, userId = USER) =>
  t.deliver(userServiceEvents["user.closed"], {
    userId,
    mode: "delete",
    closedAt: new Date(t.deps.now()).toISOString(),
    erasureDueAt: new Date(t.deps.now() + 30 * DAY).toISOString(),
  });

/**
 * Stand-in tests kept (D-126 item 3), for a reason the real stack cannot reach yet: a failing R2
 * bucket and a failing r2-backup cannot be made to fail on demand locally. Everything else this file held
 * (events, erasure, legal holds, the chargeback window, retention) runs against the real Worker,
 * Postgres, R2 and r2-backup in test/integration/privacy.test.ts.
 */

describe("erasure faults (stand-ins)", () => {
  it("changes nothing in the database when R2 fails, and the daily job retries", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.r2Fails = true;
    await close(t);
    expect(t.memory.state.disputes[0]?.description).toBe("Crushed eggs");
    expect(t.lines.some((l) => l.includes("erasure_failed"))).toBe(true);
    t.control.r2Fails = false;
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.disputes[0]?.description).toBeUndefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("does not complete when the backup copies cannot be erased", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.copiesFail = true;
    await close(t);
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    t.control.copiesFail = false;
    await t.h.runDaily(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });
});

describe("retention", () => {
  it("computes the cutoff as 24 calendar months", () => {
    expect(evidenceCutoff(Date.parse("2026-12-02T12:00:00Z")).toISOString()).toBe(
      "2024-12-02T12:00:00.000Z",
    );
  });
});
