import { orderBookingEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { addBusinessDays } from "../src/disputes";
import { uuidv7 } from "../src/lib/ids";
import {
  approval,
  booking,
  DAY,
  HOUR,
  key,
  meta,
  order,
  OTHER_USER,
  OTHER_VENDOR,
  refusal,
  setup,
  staff,
  START,
  USER,
  vendor,
} from "./helpers";
import type { T } from "./helpers";

interface Opened {
  disputeId: string;
  status: string;
  slaDueAt: string;
}

const open = (t: T, refId: string, extra: Record<string, unknown> = {}) =>
  t.h.openDispute(
    {
      userId: USER,
      refType: "order",
      refId,
      reason: "missing",
      description: "The bread was not in the bag",
      evidenceKeys: [],
      idempotencyKey: key(),
      ...extra,
    },
    meta(),
  ) as Promise<Opened>;

const resolve = (t: T, disputeId: string, extra: Record<string, unknown> = {}) =>
  t.h.resolveDispute(
    {
      disputeId,
      outcome: "partial_refund",
      refundCents: 500,
      liable: "vendor",
      note: "Bread missing, photo shows the bag",
      actor: staff("support"),
      approvalIds: [approval(1)],
      idempotencyKey: key(),
      ...extra,
    },
    meta(),
  );

describe("openDispute: policy windows", () => {
  it("opens within 24 hours of delivery, awaiting the vendor, with dispute.opened", async () => {
    const t = setup();
    const orderId = await order(t, { completed: false });
    t.advance(23 * HOUR);
    const out = await open(t, orderId, { evidenceKeys: [t.photo("order", orderId)] });
    expect(out.status).toBe("awaiting_vendor");
    const [event] = t.events("dispute.opened");
    expect(event?.data).toMatchObject({
      disputeId: out.disputeId,
      userId: USER,
      reason: "missing",
    });
    expect(JSON.stringify(event)).not.toContain("bread");
    expect(t.memory.state.disputes[0]?.vendorDueAt.getTime()).toBe(START + 23 * HOUR + 48 * HOUR);
  });

  it("refuses an order past its 24 hours, and one never delivered (NOT_ELIGIBLE)", async () => {
    const t = setup();
    const late = await order(t);
    t.advance(24 * HOUR + 1);
    expect(await refusal(open(t, late))).toBe("NOT_ELIGIBLE");
    const undelivered = await order(t, { delivered: false, completed: false });
    expect(await refusal(open(t, undelivered))).toBe("NOT_ELIGIBLE");
    expect(t.memory.state.disputes).toHaveLength(0);
  });

  it("gives a trade 7 days from completion, and a no-show its window too", async () => {
    const t = setup();
    const job = await booking(t);
    t.advance(7 * DAY);
    const out = await open(t, job, { refType: "booking", reason: "quality" });
    expect(out.status).toBe("awaiting_vendor");
    const late = await booking(t);
    t.advance(7 * DAY + 1);
    expect(await refusal(open(t, late, { refType: "booking", reason: "quality" }))).toBe(
      "NOT_ELIGIBLE",
    );
    const noShow = await booking(t, { completed: false });
    await t.deliver(orderBookingEvents["booking.no_show"], {
      bookingId: noShow,
      ref: "B12345",
      by: "user",
    });
    expect((await open(t, noShow, { refType: "booking", reason: "no_show" })).status).toBe(
      "awaiting_vendor",
    );
  });

  it("refuses a reason that does not fit the ref (a no-show on an order)", async () => {
    const t = setup();
    expect(await refusal(open(t, await order(t), { reason: "no_show" }))).toBe("NOT_ELIGIBLE");
    expect(
      await refusal(open(t, await booking(t), { refType: "booking", reason: "missing" })),
    ).toBe("NOT_ELIGIBLE");
  });

  it("refuses another customer's order and a second dispute (CONFLICT)", async () => {
    const t = setup();
    expect(await refusal(open(t, await order(t, { userId: OTHER_USER })))).toBe("NOT_FOUND");
    const mine = await order(t);
    await open(t, mine);
    expect(await refusal(open(t, mine))).toBe("CONFLICT");
  });

  it("refuses evidence that is not in the bucket, repeated or climbing out of it", async () => {
    const t = setup();
    const orderId = await order(t);
    const photo = t.photo("order", orderId);
    for (const keys of [[`order/${orderId}/missing.jpg`], [photo, photo], ["../x"], ["/abs"]]) {
      expect(await refusal(open(t, orderId, { evidenceKeys: keys }))).toBe("VALIDATION_FAILED");
    }
    expect(t.memory.state.disputes).toHaveLength(0);
  });

  it("refuses evidence filed under another order: a key is bound to its order (or booking)", async () => {
    const t = setup();
    const mine = await order(t);
    const foreign = t.photo("order", await order(t));
    expect(await refusal(open(t, mine, { evidenceKeys: [foreign] }))).toBe("VALIDATION_FAILED");
    const { disputeId } = await open(t, mine);
    expect(
      await refusal(
        t.h.addDisputeMessage(
          {
            disputeId,
            author: { type: "vendor", actor: vendor() },
            text: "See this one",
            evidenceKeys: [foreign],
            idempotencyKey: key(),
          },
          meta(),
        ),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(t.memory.state.messages).toHaveLength(0);
  });

  it("masks a card number in the description before it is stored", async () => {
    const t = setup();
    await open(t, await order(t), { description: "charged on 4111 1111 1111 1111 twice" });
    expect(t.memory.state.disputes[0]?.description).toBe("charged on [REDACTED_CARD] twice");
  });
});

describe("SLA timers", () => {
  it("counts 3 business days, skipping the weekend", () => {
    // Wednesday noon → Monday noon; Friday → Wednesday; Saturday → Wednesday.
    expect(addBusinessDays(new Date("2026-12-02T12:00:00Z"), 3).toISOString()).toBe(
      "2026-12-07T12:00:00.000Z",
    );
    expect(addBusinessDays(new Date("2026-12-04T09:00:00Z"), 3).toISOString()).toBe(
      "2026-12-09T09:00:00.000Z",
    );
    expect(addBusinessDays(new Date("2026-12-05T09:00:00Z"), 3).toISOString()).toBe(
      "2026-12-09T09:00:00.000Z",
    );
  });

  it("sends a dispute back to staff once the vendor's 48 hours pass, once", async () => {
    const t = setup();
    const { disputeId, slaDueAt } = await open(t, await order(t));
    expect(slaDueAt).toBe("2026-12-07T12:00:00.000Z");
    t.advance(48 * HOUR - 1);
    await t.h.runTimers(uuidv7());
    expect(t.events("dispute.updated")).toHaveLength(0);
    t.advance(1);
    await t.h.runTimers(uuidv7());
    await t.h.runTimers(uuidv7());
    const updated = t.events("dispute.updated");
    expect(updated).toHaveLength(1);
    expect(updated[0]?.data).toMatchObject({ disputeId, status: "open" });
    expect(t.memory.state.disputes[0]?.vendorLapsedAt).toBeDefined();
  });

  it("flags a dispute past its SLA once, and never a closed one", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    const closed = await open(t, await order(t));
    await resolve(t, closed.disputeId, { outcome: "none", refundCents: 0, approvalIds: undefined });
    t.advance(5 * DAY);
    await t.h.runTimers(uuidv7());
    await t.h.runTimers(uuidv7());
    const flagged = t.lines.filter((l) => l.includes("dispute_sla_overdue"));
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toContain(disputeId);
    expect(t.memory.state.disputes.find((d) => d.id === closed.disputeId)?.slaFlaggedAt).toBe(
      undefined,
    );
  });
});

describe("addDisputeMessage", () => {
  it("moves the dispute back to staff when the vendor answers, with dispute.updated", async () => {
    const t = setup();
    const orderId = await order(t);
    const { disputeId } = await open(t, orderId);
    const out = (await t.h.addDisputeMessage(
      {
        disputeId,
        author: { type: "vendor", actor: vendor() },
        text: "We packed it, see the photo",
        evidenceKeys: [t.photo("order", orderId, 2)],
        idempotencyKey: key(),
      },
      meta(),
    )) as { status: string };
    expect(out.status).toBe("open");
    expect(t.events("dispute.updated")[0]?.data["status"]).toBe("open");
    expect(t.memory.state.messages).toHaveLength(1);
  });

  it("lets the customer and staff write, staff without changing the status", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    const msg = (author: unknown) =>
      t.h.addDisputeMessage(
        { disputeId, author, text: "More detail", idempotencyKey: key() },
        meta(),
      ) as Promise<{ status: string }>;
    expect((await msg({ type: "customer", userId: USER })).status).toBe("awaiting_vendor");
    expect((await msg({ type: "staff", actor: staff("ops") })).status).toBe("awaiting_vendor");
    expect(t.events("dispute.updated")).toHaveLength(0);
  });

  it("refuses another customer, another vendor, vendor staff, and a closed dispute", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    const msg = (author: unknown) =>
      t.h.addDisputeMessage({ disputeId, author, text: "hi", idempotencyKey: key() }, meta());
    expect(await refusal(msg({ type: "customer", userId: OTHER_USER }))).toBe("NOT_FOUND");
    expect(await refusal(msg({ type: "vendor", actor: vendor({ vendorId: OTHER_VENDOR }) }))).toBe(
      "NOT_FOUND",
    );
    expect(await refusal(msg({ type: "vendor", actor: vendor({ role: "staff" }) }))).toBe(
      "FORBIDDEN",
    );
    await resolve(t, disputeId, { outcome: "replacement", refundCents: 0, approvalIds: undefined });
    expect(await refusal(msg({ type: "customer", userId: USER }))).toBe("INVALID_TRANSITION");
  });
});

describe("resolveDispute: refund outcomes and their approvals", () => {
  it("resolves a refund with its approval and carries the ids in dispute.resolved", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    const out = await resolve(t, disputeId);
    expect(out).toEqual({
      disputeId,
      status: "resolved",
      outcome: "partial_refund",
      refundCents: 500,
    });
    const [event] = t.events("dispute.resolved");
    expect(event?.data).toMatchObject({
      disputeId,
      outcome: "partial_refund",
      refundCents: 500,
      liable: "vendor",
      approvalIds: [approval(1)],
    });
    expect(t.memory.state.disputes[0]?.approvalCount).toBe(1);
  });

  it("refuses a refund above the threshold with one approval, or two identical ones", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    for (const approvalIds of [[approval(1)], [approval(1), approval(1)]]) {
      expect(await refusal(resolve(t, disputeId, { refundCents: 10_001, approvalIds }))).toBe(
        "STAFF_APPROVAL_REQUIRED",
      );
    }
    expect(t.events("dispute.resolved")).toHaveLength(0);
    // At the threshold one is enough; above it two different ones.
    await resolve(t, disputeId, {
      outcome: "full_refund",
      refundCents: 10_001,
      approvalIds: [approval(1), approval(2)],
    });
    expect(t.events("dispute.resolved")[0]?.data["approvalIds"]).toHaveLength(2);
  });

  it("refuses a refund the table cannot hold (above $1,000,000) as VALIDATION_FAILED", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    expect(
      await refusal(
        resolve(t, disputeId, {
          outcome: "full_refund",
          refundCents: 100_000_001,
          approvalIds: [approval(1), approval(2)],
        }),
      ),
    ).toBe("VALIDATION_FAILED");
  });

  it("takes one approval at exactly the threshold", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    await resolve(t, disputeId, { refundCents: 10_000 });
    expect(t.memory.state.disputes[0]?.status).toBe("resolved");
  });

  it("refuses a refund without approvals, and approvals on no refund (VALIDATION_FAILED)", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    expect(await refusal(resolve(t, disputeId, { approvalIds: undefined }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(await refusal(resolve(t, disputeId, { outcome: "replacement", refundCents: 0 }))).toBe(
      "VALIDATION_FAILED",
    );
  });

  it("rejects with outcome none, carries no approvals, and refuses deciding twice", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    const out = await resolve(t, disputeId, {
      outcome: "none",
      refundCents: 0,
      liable: "platform",
      approvalIds: undefined,
    });
    expect(out).toMatchObject({ status: "rejected", refundCents: 0 });
    expect(t.events("dispute.resolved")[0]?.data["approvalIds"]).toBeUndefined();
    expect(await refusal(resolve(t, disputeId))).toBe("INVALID_TRANSITION");
  });

  it("refuses ops staff and an unknown dispute", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    expect(await refusal(resolve(t, disputeId, { actor: staff("ops") }))).toBe("NOT_FOUND");
    expect(await refusal(resolve(t, "00000000-0000-7000-8000-0000000000ff"))).toBe("NOT_FOUND");
  });

  it("never logs the approval ids or the note", async () => {
    const t = setup();
    const { disputeId } = await open(t, await order(t));
    await resolve(t, disputeId, { refundCents: 20_000, approvalIds: [approval(7)] }).catch(
      () => undefined,
    );
    expect(t.lines.join("\n")).not.toContain(approval(7));
    expect(t.lines.join("\n")).not.toContain("Bread missing");
  });
});
