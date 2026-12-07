import { deliveryServiceEvents, userServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { ERASE_AFTER_DAYS, KEYED_RETENTION_DAYS, LINK_ANSWER_MINUTES } from "../src/privacy";
import { draft, MINUTE, must, OTHER_USER, ready, setup, USER } from "./helpers";
import type { T } from "./helpers";

/**
 * Erasure on `user.closed` and the retention sweep (docs/ALGORITHMS.md §22): the drop-off snapshot
 * is erased once the dispute and chargeback windows have passed; the order, its amounts and its
 * history stay under the user id (financial records). Keyed answers go after 30 days; one stored
 * before D-164 with a PIN or pay link in it goes once that link is dead (35 minutes).
 */
const DAY = 86_400_000;
const SWEEP = "00000000-0000-7000-8000-000000000099";

async function completed(t: T) {
  t.control.quotes = [800, 800];
  const d = await ready(t);
  const deliveryId = must(t.order(d.draftId).deliveryId);
  await t.deliver(deliveryServiceEvents["delivery.delivered"], {
    deliveryId,
    orderId: d.draftId,
    provider: "uber_direct",
  });
  expect(t.order(d.draftId).status).toBe("COMPLETED");
  return d;
}

const closing = (t: T, userId = USER) => ({
  userId,
  mode: "delete" as const,
  closedAt: new Date(t.now()).toISOString(),
  erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
});
const closed = (t: T, userId = USER) =>
  t.deliver(userServiceEvents["user.closed"], closing(t, userId));

describe("erasure on user.closed (§22)", () => {
  it("schedules the snapshot's erasure and answers only once it is erased (decision 7)", async () => {
    const t = setup();
    const d = await completed(t);
    const first = await closed(t);
    await t.deliver(userServiceEvents["user.closed"], closing(t), first.envelope);
    // Still inside the windows: kept for a dispute or a chargeback, so not answered yet.
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    expect(t.order(d.draftId).dropoff).toBeDefined();
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).dropoff).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    t.advance(ERASE_AFTER_DAYS * DAY + 1);
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    const answers = t.events("privacy.erasure_completed");
    expect(answers).toHaveLength(1);
    expect(answers[0]?.data).toEqual({ userId: USER, service: "order-booking-service" });
  });

  it("erases the drop-off snapshot once the windows have passed, and keeps the order", async () => {
    const t = setup();
    const d = await completed(t);
    await closed(t);
    t.advance(ERASE_AFTER_DAYS * DAY + 1);
    await t.h.runDue(SWEEP);
    const order = t.order(d.draftId);
    expect(order.dropoff).toBeUndefined();
    expect(order.status).toBe("COMPLETED");
    expect(order.userId).toBe(USER);
    expect(order.totals.totalCents).toBe(d.totals.totalCents);
  });

  it("never erases an order still open, even past the windows", async () => {
    const t = setup();
    const d = await draft(t);
    await closed(t);
    t.advance(ERASE_AFTER_DAYS * DAY + 1);
    // The draft expires in the same sweep; erasure waits for the closing to age.
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).dropoff).toBeDefined();
    t.advance(ERASE_AFTER_DAYS * DAY + 1);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).dropoff).toBeUndefined();
  });

  it("touches only the closed user's orders", async () => {
    const t = setup();
    const d = await completed(t);
    await closed(t, OTHER_USER);
    t.advance(ERASE_AFTER_DAYS * DAY + 1);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).dropoff).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("a user without orders is answered at once", async () => {
    const t = setup();
    await closed(t);
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });
});

describe("retention (§22)", () => {
  it("deletes keyed answers after 30 days, and keeps newer ones", async () => {
    const t = setup();
    await draft(t);
    expect(t.memory.state.keyed.size).toBeGreaterThan(0);
    t.advance(KEYED_RETENTION_DAYS * DAY - 1);
    await t.h.runDue(SWEEP);
    expect(t.memory.state.keyed.size).toBeGreaterThan(0);
    t.advance(2);
    await t.h.runDue(SWEEP);
    expect(t.memory.state.keyed.size).toBe(0);
  });
});

describe("answers stored with a link before D-164 (§22)", () => {
  it("are deleted once 35 minutes old; newer ones, answers without a link and other methods' stay", async () => {
    const t = setup();
    const at = (minutesAgo: number) => new Date(t.now() - minutesAgo * MINUTE);
    const put = (method: string, key: string, response: object, minutesAgo: number) => {
      t.memory.state.keyed.set(`${method}:${key}`, {
        requestHash: "0".repeat(64),
        response,
        createdAt: at(minutesAgo),
      });
    };
    const answer = { status: "AWAITING_PAYMENT", paymentPlan: { walletCents: 0, linkCents: 1 } };
    const old = LINK_ANSWER_MINUTES + 1;
    put(
      "requestConfirmation",
      "pin",
      { ...answer, pinLinkUrl: "https://old.example.test/l/a" },
      old,
    );
    put(
      "requestBookingConfirmation",
      "pay",
      { ...answer, payLinkUrl: "https://old.example.test/l/b" },
      old,
    );
    put(
      "requestExtraConfirmation",
      "extra",
      { ...answer, pinLinkUrl: "https://old.example.test/l/c" },
      old,
    );
    put(
      "requestConfirmation",
      "young",
      { ...answer, pinLinkUrl: "https://old.example.test/l/d" },
      LINK_ANSWER_MINUTES - 1,
    );
    put("requestConfirmation", "no-link", answer, old);
    put("createDraft", "other", { pinLinkUrl: "not a link answer" }, old);
    await t.h.runDue(SWEEP);
    expect([...t.memory.state.keyed.keys()].sort()).toEqual([
      "createDraft:other",
      "requestConfirmation:no-link",
      "requestConfirmation:young",
    ]);
    // Counts only in the log.
    expect(t.lines.join("\n")).toContain('"linkAnswers":3');
    expect(t.lines.join("\n")).not.toContain("example.test");
    t.advance(2 * MINUTE);
    await t.h.runDue(SWEEP);
    expect([...t.memory.state.keyed.keys()].sort()).toEqual([
      "createDraft:other",
      "requestConfirmation:no-link",
    ]);
  });
});
