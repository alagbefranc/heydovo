import { authSecurityEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { SYSTEM } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import type { LinkRow } from "../src/store";
import { harness, OTHER_USER, USER } from "./helpers";
import type { Harness } from "./helpers";

/**
 * A freeze reaches the wallet (D-152, the owner 2026-12-05): `security.block_set` closes the
 * customer's open links on our page, then cancels their PaymentIntents. Stripe's side runs for real
 * in test/integration/stripe.test.ts; the fake refuses every link PaymentIntent call, so here only
 * the order of the steps and what is left alone.
 */
const blockSet = (
  t: Harness,
  data: { subjectType: "user"; subjectId: string; kind: "frozen" | "sim_change"; cause?: "not_me" },
) =>
  buildEnvelope(
    authSecurityEvents["security.block_set"],
    {
      data,
      correlationId: uuidv7(),
      idempotencyKey: uuidv7(),
      actor: { kind: "user", id: USER },
    },
    () => t.now(),
  );

async function link(t: Harness, over: Partial<LinkRow>) {
  const row: LinkRow = {
    id: uuidv7(),
    holdId: uuidv7(),
    userId: USER,
    refType: "order",
    refId: uuidv7(),
    part: "order",
    amountCents: 2000,
    paymentIntentId: `pi_fake${uuidv7().replaceAll("-", "")}`,
    holdKind: "link_auth",
    failedAttempts: 0,
    status: "open",
    expiresAt: new Date(t.now() + 20 * 60_000),
    createdAt: new Date(t.now()),
    ...over,
  };
  await t.db.store.tx(SYSTEM, async (tx) => tx.insertLink(row));
  return row;
}

const statusOf = (t: Harness, id: string) => t.db.state.links.find((l) => l.id === id)?.status;

describe("a freeze (security.block_set) on our pay page's links", () => {
  it("closes the customer's open links first, and is retried until Stripe has cancelled them", async () => {
    const t = harness();
    const mine = await link(t, {});
    const paid = await link(t, { status: "paid" });
    const theirs = await link(t, { userId: OTHER_USER });
    const lapsed = await link(t, { expiresAt: new Date(t.now() - 60_000) });
    const event = blockSet(t, {
      subjectType: "user",
      subjectId: USER,
      kind: "frozen",
      cause: "not_me",
    });
    // Stripe unreachable: the links are closed already, the event is not recorded (redelivered).
    await expect(t.h.handleEvent(event)).rejects.toThrow();
    expect(statusOf(t, mine.id)).toBe("expired");
    expect(statusOf(t, paid.id)).toBe("paid");
    expect(statusOf(t, theirs.id)).toBe("open");
    expect(statusOf(t, lapsed.id)).toBe("open");
    // Redelivered: the closed link is still within its 30 minutes, so its cancel is tried again.
    await expect(t.h.handleEvent(event)).rejects.toThrow();
    expect(statusOf(t, mine.id)).toBe("expired");
  });

  it("a freeze with no live link is handled once; any other block changes nothing", async () => {
    const t = harness();
    const frozen = blockSet(t, { subjectType: "user", subjectId: USER, kind: "frozen" });
    expect(await t.h.handleEvent(frozen)).toBe("processed");
    // A link made after the freeze (pay by link still works while Frozen) is left alone when the
    // same event is redelivered or replayed later (security review M1).
    const mine = await link(t, { createdAt: new Date(t.now() + 60_000) });
    expect(await t.h.handleEvent(frozen)).toBe("duplicate");
    expect(statusOf(t, mine.id)).toBe("open");
    const other = blockSet(t, { subjectType: "user", subjectId: USER, kind: "sim_change" });
    expect(await t.h.handleEvent(other)).toBe("ignored");
    expect(statusOf(t, mine.id)).toBe("open");
  });
});
