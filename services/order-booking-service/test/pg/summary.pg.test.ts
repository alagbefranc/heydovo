import { describe, expect, it } from "vitest";

import { draft, key, meta, MINUTE, PALM, preparing, refusal, staff, USER } from "../helpers";
import type { DraftOut } from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * The summary marked shown (D-128 item 2), the customer's first name before a delivery is paid
 * (D-129) and the courier's details at ready (D-128 item 1), on the real store (svc_orders_app,
 * scripts/test-pg.sh). The services it calls are test/helpers.ts stand-ins; the delivery flow with
 * the real delivery Worker and Uber's Test app is in test/bindings/flows.test.ts.
 */
const pg = describe.skipIf(URL === undefined);

const mark = (t: PgT, draftId: string, summaryHash: string, idempotencyKey = key("shown")) =>
  t.h.markSummaryShown({ draftId, summaryHash, idempotencyKey }, meta());
const confirm = (t: PgT, draftId: string, summaryHash: string) =>
  t.h.requestConfirmation({ draftId, summaryHash, idempotencyKey: key("c") }, meta());

pg("markSummaryShown: the summary's 30 minutes count from when it was sent (real database)", () => {
  it("marked 25 minutes after the draft, it can be confirmed 35 minutes after; unmarked it cannot", async () => {
    const t = pgSetup();
    const marked = await draft(t, { fulfilment: "pickup" });
    const unmarked = await draft(t, { fulfilment: "pickup" });
    t.advance(25 * MINUTE);
    const answer = await mark(t, marked.draftId, marked.summaryHash);
    expect(answer).toEqual({
      draftId: marked.draftId,
      summaryHash: marked.summaryHash,
      summaryExpiresAt: new Date(t.now() + 30 * MINUTE).toISOString(),
    });
    expect((await t.row(marked.draftId)).summaryShownAt.getTime()).toBe(t.now());
    t.advance(10 * MINUTE);
    expect((await refusal(confirm(t, unmarked.draftId, unmarked.summaryHash))).code).toBe(
      "SUMMARY_CHANGED",
    );
    // The sweep honours it too: only the unmarked summary has expired.
    await t.h.runDue("00000000-0000-7000-8000-000000000099");
    expect((await t.row(unmarked.draftId)).status).toBe("EXPIRED");
    expect(await confirm(t, marked.draftId, marked.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
  });

  it("refuses another summary, an expired one and an order past its summary; changes nothing", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    const before = (await t.row(d.draftId)).summaryShownAt;
    expect((await refusal(mark(t, d.draftId, "f".repeat(64)))).code).toBe("SUMMARY_CHANGED");
    expect(
      (await refusal(mark(t, "00000000-0000-7000-8000-00000000dead", d.summaryHash))).code,
    ).toBe("NOT_FOUND");
    t.advance(31 * MINUTE);
    // Never brings an expired summary back: the agent asks for a new one (updateDraft).
    expect((await refusal(mark(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
    expect((await t.row(d.draftId)).summaryShownAt).toEqual(before);

    const paying = await draft(t, { fulfilment: "pickup" });
    await confirm(t, paying.draftId, paying.summaryHash);
    expect((await refusal(mark(t, paying.draftId, paying.summaryHash))).code).toBe(
      "INVALID_TRANSITION",
    );
  });

  it("marked again, the summary still never lives past twice its 30 minutes from being priced", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    t.advance(29 * MINUTE);
    await mark(t, d.draftId, d.summaryHash);
    t.advance(2 * MINUTE);
    // Its window is open (marked 2 minutes ago), but it was priced 31 minutes ago.
    expect((await refusal(mark(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
    t.advance(28 * MINUTE);
    expect(await confirm(t, d.draftId, d.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
  });

  it("a retry with the same key answers the first answer; another input with it is refused", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    const k = key("shown");
    const first = await mark(t, d.draftId, d.summaryHash, k);
    t.advance(MINUTE);
    expect(await mark(t, d.draftId, d.summaryHash, k)).toEqual(first);
    // Marked in the millisecond it was priced: kept 1 ms later, so the mark shows (D-131 item 2).
    expect((await t.row(d.draftId)).summaryShownAt.getTime()).toBe(t.now() - MINUTE + 1);
    expect((await refusal(mark(t, d.draftId, "e".repeat(64), k))).code).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
  });
});

pg("D-131 item 2: the agent's door confirms only a summary marked shown (real database)", () => {
  const agentConfirm = (t: PgT, draftId: string, summaryHash: string) =>
    t.h.requestConfirmationMarked({ draftId, summaryHash, idempotencyKey: key("c") }, meta());

  it("unmarked: SUMMARY_CHANGED on the agent's door, nothing asked or changed; the plain method asks for no mark", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    expect((await refusal(agentConfirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
    expect((await t.row(d.draftId)).status).toBe("SUMMARY_SHOWN");
    expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(0);
    expect(await confirm(t, d.draftId, d.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
  });

  it("marked (even in the millisecond it was priced): confirmed; a new summary needs its own mark", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    await mark(t, d.draftId, d.summaryHash);
    const next = (await t.h.updateDraft(
      { draftId: d.draftId, items: [{ productId: PALM, qty: 1 }], idempotencyKey: key("u") },
      meta(),
    )) as DraftOut;
    expect((await refusal(agentConfirm(t, d.draftId, next.summaryHash))).code).toBe(
      "SUMMARY_CHANGED",
    );
    t.advance(MINUTE);
    await mark(t, d.draftId, next.summaryHash);
    expect(await agentConfirm(t, d.draftId, next.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
  });

  it("a mark's window ends too: 30 minutes after it (the usual summary check)", async () => {
    const t = pgSetup();
    const d = await draft(t, { fulfilment: "pickup" });
    t.advance(MINUTE);
    await mark(t, d.draftId, d.summaryHash);
    t.advance(30 * MINUTE + 1);
    expect((await refusal(agentConfirm(t, d.draftId, d.summaryHash))).code).toBe("SUMMARY_CHANGED");
  });
});

pg("D-129: a delivery needs the customer's first name before payment (real database)", () => {
  it("no first name: FIRST_NAME_REQUIRED, nothing asked of payment; saved, the same summary confirms", async () => {
    const t = pgSetup();
    t.control.profile = { phoneE164: "+12045550123" };
    const d = await draft(t, { fulfilment: "delivery" });
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("FIRST_NAME_REQUIRED");
    // A blank name is no name.
    t.control.profile = { firstName: "  ", phoneE164: "+12045550123" };
    expect((await refusal(confirm(t, d.draftId, d.summaryHash))).code).toBe("FIRST_NAME_REQUIRED");
    expect((await t.row(d.draftId)).status).toBe("SUMMARY_SHOWN");
    expect(t.calls(t.fakes.auth, "createSecureLink")).toHaveLength(0);
    // Once for the draft (the phone, D-136), then once per confirmation (the name).
    expect(t.calls(t.fakes.users, "getCourierContact")).toEqual([
      { userId: USER },
      { userId: USER },
      { userId: USER },
    ]);

    t.control.profile = { firstName: "Ada", phoneE164: "+12045550123" };
    expect(await confirm(t, d.draftId, d.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
  });

  it("a pickup order never asks for the name", async () => {
    const t = pgSetup();
    t.control.profile = { phoneE164: "+12045550123" };
    const d = await draft(t, { fulfilment: "pickup" });
    expect(await confirm(t, d.draftId, d.summaryHash)).toMatchObject({
      status: "AWAITING_PAYMENT",
    });
    expect(t.calls(t.fakes.users, "getCourierContact")).toHaveLength(0);
  });
});

pg("D-128 item 1: the courier's details at ready (real database)", () => {
  const ready = async (t: PgT) => {
    const d = await preparing(t, { fulfilment: "delivery" });
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
    return d;
  };

  it("book gets the store's name and public phone, the customer's first name and phone, the items as name and quantity", async () => {
    const t = pgSetup();
    const d = await ready(t);
    const [booked] = t.calls(t.fakes.delivery, "book");
    expect(booked?.["courier"]).toEqual({
      storeName: "Mama's Kitchen",
      storePhone: "+12045550100",
      customerFirstName: "Ada",
      customerPhone: "+12045550123",
      items: [
        { name: "Palm oil 1L", quantity: 2 },
        { name: "Plantain chips", quantity: 1 },
      ],
    });
    const row = await t.row(d.draftId);
    expect(row.deliveryId).toBeDefined();
    // Read fresh for the call and kept nowhere: not on the order, its events or its keyed answers.
    const stored = JSON.stringify([
      row,
      await t.outbox(d.draftId),
      await t.sql("select response from orders.idempotency", []),
    ]);
    expect(stored).not.toContain("+12045550100");
    expect(stored).not.toContain("+12045550123");
    expect(t.lines.join("\n")).not.toContain("+1204555");
  });

  for (const [what, change] of [
    ["the store has no public phone", (t: PgT) => (t.control.storeContact = undefined)],
    [
      "the customer's name was erased after confirmation",
      (t: PgT) => (t.control.profile = { phoneE164: "+12045550123" }),
    ],
    ["the customer has no phone", (t: PgT) => (t.control.profile = { firstName: "Ada" })],
    [
      "vendor-service cannot be asked",
      (t: PgT) =>
        ((t.deps as { storeContact: unknown }).storeContact = () =>
          Promise.reject(new Error("unavailable"))),
    ],
    [
      "user-service cannot be asked",
      (t: PgT) =>
        ((t.deps.clients as { users: unknown }).users = {
          getCourierContact: () => Promise.reject(new Error("unavailable")),
        }),
    ],
  ] as const) {
    it(`${what}: no courier details, never made up; book answers UNAVAILABLE and the order waits`, async () => {
      const t = pgSetup();
      const d = await preparing(t, { fulfilment: "delivery" });
      change(t);
      await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
      // Asked (and once retried by the client, UNAVAILABLE being passing), never with details.
      const calls = t.calls(t.fakes.delivery, "book");
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).not.toHaveProperty("courier");
      const row = await t.row(d.draftId);
      expect(row).toMatchObject({ status: "READY", courierPending: true });
      expect(row.deliveryId).toBeUndefined();
      expect(t.lines.join("\n")).toContain("courier details missing");
      expect(t.lines.join("\n")).not.toContain("+1204555");
      expect(t.lines.join("\n")).not.toContain("Ada");
    });
  }
});
