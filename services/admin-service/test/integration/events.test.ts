import {
  adminServiceEvents,
  agentOrchestratorEvents,
  authSecurityEvents,
  orderBookingEvents,
  reviewsDisputesEvents,
  Uuid,
  vendorServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import type { z } from "zod";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";
import {
  advance,
  at,
  bindings,
  audit,
  call,
  DAY,
  deliver,
  envelope,
  handle,
  HOUR,
  itemsOf,
  key,
  logged,
  NOW,
  queueOf,
  sql,
  staff,
  start,
  stop,
} from "./helpers";

/**
 * The events admin-service consumes, through the real queue handler and Postgres (as
 * `svc_admin_app` under RLS). Each event is built from packages/contracts as its producer's outbox
 * would publish it. "through the real local queues" sends them on the queues this Worker consumes;
 * the other tests hand them to the queue handler, which shows what became of each message.
 */

const setup: Integration = inject("integration");
const PHONE = "+15005550006";

describe.skipIf(setup.skip !== undefined)(
  `events, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    let user: string;
    beforeEach(async () => {
      await start();
      user = uuidv7();
    });
    afterEach(stop);

    type BlockSet = z.input<(typeof authSecurityEvents)["security.block_set"]["data"]>;
    const block = (data: Partial<BlockSet> & Pick<BlockSet, "kind">) =>
      deliver(authSecurityEvents["security.block_set"], {
        subjectType: "user",
        subjectId: user,
        ...data,
      });
    const refund = (over: Record<string, unknown> = {}) => ({
      userId: user,
      refType: "order" as const,
      refId: uuidv7(),
      itemId: uuidv7(),
      amountCents: 1_250,
      countInWindow: 3,
      centsInWindow: 8_000,
      ...over,
    });

    describe("security blocks open review items (§18)", () => {
      it.each([
        ["sim_change", undefined, "sim_change"],
        ["frozen", "not_me", "not_me"],
        ["frozen", "factor_cancel", "not_me"],
        ["frozen", "factor_undo", "not_me"],
        // A freeze whose cause its producer does not name: someone still looks at it.
        ["frozen", undefined, "not_me"],
        ["inactive_reset", undefined, "inactive_reset"],
      ] as const)("%s (%s) opens %s, due in four business hours", async (kind, cause, item) => {
        const { outcome } = await block({ kind, ...(cause === undefined ? {} : { cause }) });
        expect(outcome).toBe("ack");
        const [row, ...more] = await itemsOf(user);
        expect(more).toEqual([]);
        expect(row).toMatchObject({
          kind: item,
          subject_type: "user",
          status: "open",
          assignee_id: null,
          opened_by: { kind: "system" },
        });
        expect((row?.["sla_due_at"] as Date).toISOString()).toBe(at(4 * HOUR));
        expect(await audit(String(row?.["id"]))).toMatchObject([
          { actor_kind: "system", action: "review_item.opened", target_type: "review_item" },
        ]);
      });

      it.each([
        ["step_up", "vendor_command_lock"],
        ["staff_phone_frozen", "not_me"],
      ] as const)("a vendor phone's %s opens %s on that phone", async (kind, item) => {
        await sql("delete from admin.review_items where subject_id = $1", [PHONE]);
        await block({ subjectType: "staff_phone", subjectId: PHONE, kind });
        expect(await itemsOf(PHONE)).toMatchObject([{ kind: item, subject_type: "staff_phone" }]);
      });

      it.each(["locked", "reset_required", "post_reset_cap"] as const)(
        "%s opens nothing: the owner ends it, or nobody can",
        async (kind) => {
          expect((await block({ kind })).outcome).toBe("ack");
          expect(await itemsOf(user)).toEqual([]);
        },
      );

      it("an event the queue brings late is due from when it happened", async () => {
        const def = authSecurityEvents["security.block_set"];
        const body = envelope(def, { subjectType: "user", subjectId: user, kind: "sim_change" });
        advance(3 * HOUR);
        await handle(body, queueOf(def));
        const [row] = await itemsOf(user);
        expect((row?.["sla_due_at"] as Date).toISOString()).toBe(at(4 * HOUR));
        expect((row?.["created_at"] as Date).toISOString()).toBe(at(3 * HOUR));
      });

      it("two of the same alarm at the same moment are one item", async () => {
        await Promise.all([block({ kind: "sim_change" }), block({ kind: "sim_change" })]);
        expect(await itemsOf(user)).toHaveLength(1);
      });

      it("a staff member the producer does not name still opens the item", async () => {
        const { outcome } = await deliver(
          authSecurityEvents["security.block_set"],
          { subjectType: "user", subjectId: user, kind: "frozen" },
          { kind: "staff" },
        );
        expect(outcome).toBe("ack");
        expect(await itemsOf(user)).toHaveLength(1);
      });

      it.each([
        ["not_me", /That wasn't me.*themselves/],
        ["factor_cancel", /cancel page.*[Ss]taff only/],
        ["factor_undo", /change is suspended.*[Ss]taff only.*decides whether the change stays/],
        [undefined, /cause was not sent.*before lifting/],
      ] as const)("a freeze (%s) says whose it is to lift (§18)", async (cause, says) => {
        await block({ kind: "frozen", ...(cause === undefined ? {} : { cause }) });
        expect((await itemsOf(user))[0]?.["reason"]).toMatch(says);
      });

      it("a block that ends by itself says when", async () => {
        await block({ kind: "sim_change", until: at(3 * DAY) });
        const reason = String((await itemsOf(user))[0]?.["reason"]);
        expect(reason).toContain(at(3 * DAY));
        expect(reason).toMatch(/no other risk signal/);
      });

      it("an id in capitals is the same id", async () => {
        const upper = envelope(
          authSecurityEvents["security.block_set"],
          { subjectType: "user", subjectId: user.toUpperCase(), kind: "sim_change" },
          { kind: "user", id: user.toUpperCase() },
        );
        const queue = queueOf(authSecurityEvents["security.block_set"]);
        expect(await handle(upper, queue)).toBe("ack");
        await block({ kind: "sim_change" });
        expect(await itemsOf(user)).toMatchObject([{ opened_by: { kind: "user", id: user } }]);
      });

      it("the same alarm twice is one item while it is unresolved; another cause is its own", async () => {
        await block({ kind: "frozen", cause: "not_me" });
        await block({ kind: "frozen", cause: "not_me" });
        await block({ kind: "frozen", cause: "factor_undo" });
        const rows = await itemsOf(user);
        expect(rows).toHaveLength(2);
        const first = rows.find((r) => String(r["reason"]).includes("That wasn't me"));
        expect(rows.some((r) => String(r["reason"]).includes("suspended"))).toBe(true);
        await call("resolveReviewItem", {
          actor: staff(),
          reviewItemId: first?.["id"],
          resolution: "Called back.",
          idempotencyKey: key(),
        });
        await block({ kind: "frozen", cause: "not_me" });
        expect(await itemsOf(user)).toHaveLength(3);
      });
    });

    describe("a block that was lifted: its item stays open and says so (§18 closes none)", () => {
      const lifted = (kind: "frozen" | "sim_change", by: "owner" | "staff" | "itself") => {
        const id = crypto.randomUUID();
        return deliver(
          authSecurityEvents["security.block_lifted"],
          {
            subjectType: "user",
            subjectId: user,
            kind,
            ...(by === "staff" ? { liftedBy: id } : {}),
          },
          by === "staff"
            ? { kind: "staff", id }
            : by === "owner"
              ? { kind: "user", id: user }
              : { kind: "system" },
        );
      };

      it.each([
        ["frozen", "owner", /^The owner lifted/],
        ["frozen", "staff", /^Staff lifted/],
        ["sim_change", "staff", /^Staff lifted/],
        ["sim_change", "itself", /^The block ended by itself/],
      ] as const)("%s, by %s", async (kind, by, says) => {
        await block({ kind, ...(kind === "frozen" ? { cause: "not_me" as const } : {}) });
        const before = String((await itemsOf(user))[0]?.["reason"]);
        advance(HOUR);
        expect((await lifted(kind, by)).outcome).toBe("ack");
        const [row, ...more] = await itemsOf(user);
        expect(more).toEqual([]);
        expect(row).toMatchObject({ status: "open", resolution: null });
        const reason = String(row?.["reason"]);
        expect(reason).toMatch(says);
        expect(reason).toContain(at(HOUR));
        // What it was opened for is still there.
        expect(reason.endsWith(before)).toBe(true);
        expect(await audit(user)).toMatchObject([
          { action: "security.block_lifted", after: { kind, items: [row?.["id"]] } },
        ]);
      });

      it("a lift that arrives before its block is still noted", async () => {
        const def = authSecurityEvents["security.block_set"];
        const set = envelope(def, {
          subjectType: "user",
          subjectId: user,
          kind: "frozen",
          cause: "not_me",
        });
        advance(HOUR);
        await lifted("frozen", "owner");
        await handle(set, queueOf(def));
        expect(await itemsOf(user)).toMatchObject([
          { status: "open", reason: expect.stringMatching(/^The owner lifted/) as string },
        ]);
      });

      it("a lift from before the block says nothing about it; frozen again after a lift says so", async () => {
        await lifted("frozen", "owner");
        advance(HOUR);
        await block({ kind: "frozen", cause: "not_me" });
        const reason = async () => String((await itemsOf(user))[0]?.["reason"]);
        expect(await reason()).toMatch(/^The owner said/);
        advance(HOUR);
        await lifted("frozen", "owner");
        advance(HOUR);
        await block({ kind: "frozen", cause: "not_me" });
        expect(await itemsOf(user)).toHaveLength(1);
        expect(await reason()).toMatch(new RegExp(`^Again on ${at(3 * HOUR)}.*The owner lifted`));
      });

      it("a resolved item is left as it was", async () => {
        await block({ kind: "sim_change" });
        const [row] = await itemsOf(user);
        await call("resolveReviewItem", {
          actor: staff(),
          reviewItemId: row?.["id"],
          resolution: "Checked.",
          idempotencyKey: key(),
        });
        expect((await lifted("sim_change", "staff")).outcome).toBe("ack");
        expect((await itemsOf(user))[0]?.["reason"]).toBe(row?.["reason"]);
      });

      it("notes never grow past what the contract allows", async () => {
        await block({ kind: "frozen", cause: "not_me" });
        for (let i = 0; i < 12; i++) {
          advance(HOUR);
          await lifted("frozen", "owner");
        }
        const [row] = await itemsOf(user);
        expect(String(row?.["reason"]).length).toBeLessThanOrEqual(500);
        const { items } = await call<{ items: unknown[] }>("listReviewItems", { actor: staff() });
        expect(items).toHaveLength(1);
      });
    });

    it("a chargeback opens an item due three days before Stripe's deadline", async () => {
      const caseId = uuidv7();
      await deliver(walletPaymentsEvents["chargeback.opened"], {
        caseId,
        userId: user,
        refType: "order",
        refId: uuidv7(),
        amountCents: 4_200,
        evidenceDueAt: at(10 * DAY),
      });
      const [row] = await itemsOf(caseId);
      expect(row).toMatchObject({ kind: "chargeback", subject_type: "chargeback_case" });
      expect((row?.["sla_due_at"] as Date).toISOString()).toBe(at(7 * DAY));
      expect(row?.["reason"]).toContain("$42.00");
    });

    describe("a chargeback case has one item, open only while the case is", () => {
      let caseId: string;
      beforeEach(() => {
        caseId = uuidv7();
      });
      const opened = (evidenceDueAt = at(10 * DAY)) =>
        envelope(walletPaymentsEvents["chargeback.opened"], {
          caseId,
          userId: user,
          refType: "order",
          refId: "01985f2e-5a5a-7000-8000-000000000001",
          amountCents: 4_200,
          evidenceDueAt,
        });
      const closed = (outcome: "won" | "lost" = "won") =>
        envelope(walletPaymentsEvents["chargeback.closed"], {
          caseId,
          outcome,
          amountCents: 4_200,
        });
      const send = (body: unknown) =>
        handle(body, queueOf(walletPaymentsEvents["chargeback.opened"]));

      it.each(["won", "lost"] as const)("closed (%s): the item closes with it", async (outcome) => {
        await send(opened());
        const finance = staff("finance");
        const [row] = await itemsOf(caseId);
        await call("assignReviewItem", {
          actor: finance,
          reviewItemId: row?.["id"],
          assigneeId: finance.id,
          idempotencyKey: key(),
        });
        advance(DAY);
        expect(await send(closed(outcome))).toBe("ack");
        expect(await itemsOf(caseId)).toMatchObject([
          {
            status: "resolved",
            assignee_id: finance.id,
            resolved_by: null,
            resolved_at: new Date(at(DAY)),
            resolution: expect.stringContaining(outcome) as string,
          },
        ]);
        expect((await audit(String(row?.["id"]))).at(-1)).toMatchObject({
          actor_kind: "system",
          action: "review_item.closed",
          before: { status: "in_review", assigneeId: finance.id },
          after: { status: "resolved", assigneeId: finance.id },
        });
        // Read back as the contract has it, though no staff member resolved it.
        const { items } = await call<{ items: unknown[] }>("listReviewItems", { actor: finance });
        expect(items).toMatchObject([{ status: "resolved", resolvedAt: at(DAY) }]);
      });

      it("closed before anyone took it", async () => {
        await send(opened());
        await send(closed());
        expect(await itemsOf(caseId)).toMatchObject([{ status: "resolved", assignee_id: null }]);
      });

      it("the closing arrives first: the late opening leaves no open item", async () => {
        const first = opened();
        advance(DAY);
        expect(await send(closed("lost"))).toBe("ack");
        expect(await itemsOf(caseId)).toEqual([]);
        expect(await send(first)).toBe("ack");
        expect(await itemsOf(caseId)).toMatchObject([
          { status: "resolved", resolution: expect.stringContaining("lost") as string },
        ]);
        await send(opened(at(20 * DAY)));
        expect(await itemsOf(caseId)).toHaveLength(1);
      });

      it("both at the same moment", async () => {
        const [a, b] = [opened(), closed()];
        expect(await Promise.all([send(a), send(b)])).toEqual(["ack", "ack"]);
        expect(await itemsOf(caseId)).toMatchObject([{ status: "resolved" }]);
      });

      it("sent again with a new date: the same item, with the new deadline", async () => {
        await send(opened());
        await send(opened());
        await send(opened(at(20 * DAY)));
        const [row, ...more] = await itemsOf(caseId);
        expect(more).toEqual([]);
        expect((row?.["sla_due_at"] as Date).toISOString()).toBe(at(17 * DAY));
        expect(row?.["reason"]).toContain(at(20 * DAY));
        expect(row?.["reason"]).not.toContain(at(10 * DAY));
        expect((await audit(String(row?.["id"]))).at(-1)).toMatchObject({
          action: "review_item.deadline_changed",
          before: { slaDueAt: at(7 * DAY) },
          after: { slaDueAt: at(17 * DAY) },
        });
      });

      it("once staff resolved it, only a new date brings the case back", async () => {
        await send(opened());
        const [row] = await itemsOf(caseId);
        await call("resolveReviewItem", {
          actor: staff("finance"),
          reviewItemId: row?.["id"],
          resolution: "Evidence sent.",
          idempotencyKey: key(),
        });
        advance(1_000);
        await send(opened());
        expect(await itemsOf(caseId)).toHaveLength(1);
        await send(opened(at(20 * DAY)));
        expect((await itemsOf(caseId)).map((r) => r["status"])).toEqual(["resolved", "open"]);
      });
    });

    it("every photo refund over the limit opens its own item, with what staff decide on (D-038)", async () => {
      const data = refund();
      await deliver(walletPaymentsEvents["refund.review_required"], data);
      await deliver(walletPaymentsEvents["refund.review_required"], { ...data, itemId: uuidv7() });
      await deliver(walletPaymentsEvents["refund.review_required"], {
        ...data,
        itemId: undefined,
        amountCents: 900,
      });
      const rows = await itemsOf(data.refId);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ kind: "photo_refund_review", subject_type: "order" });
      const reason = String(
        rows.map((r) => r["reason"]).find((r) => String(r).includes(data.itemId)),
      );
      for (const part of ["$12.50", "3 ", "$80.00", user, data.itemId]) {
        expect(reason).toContain(part);
      }
      const booking = refund({ refType: "booking", itemId: undefined });
      await deliver(walletPaymentsEvents["refund.review_required"], booking);
      expect(await itemsOf(booking.refId)).toMatchObject([{ subject_type: "booking" }]);
    });

    it("the same refund asked for again is the same item (§20: per ref, reason and item)", async () => {
      // The wallet announces it on every try, each time as a new event.
      const data = refund();
      await deliver(walletPaymentsEvents["refund.review_required"], data);
      await deliver(walletPaymentsEvents["refund.review_required"], { ...data, countInWindow: 4 });
      expect(await itemsOf(data.refId)).toHaveLength(1);
      const whole = refund({ itemId: undefined });
      await deliver(walletPaymentsEvents["refund.review_required"], whole);
      await deliver(walletPaymentsEvents["refund.review_required"], whole);
      expect(await itemsOf(whole.refId)).toHaveLength(1);
    });

    describe("what is only recorded, in the audit log", () => {
      it("an inbox event proves no sender: its actor is a claim, never the line's (D-058)", async () => {
        const orderId = uuidv7();
        const claimed = { kind: "staff", id: crypto.randomUUID(), via: "admin_portal" } as const;
        await deliver(
          orderBookingEvents["delivery.over_cap_cancelled"],
          { orderId, ref: "D12345", riseCents: 2_000, refundCents: 4_000, cause: "no_reply" },
          claimed,
        );
        expect(await audit(orderId)).toMatchObject([
          {
            actor_kind: "system",
            actor_id: null,
            after: { riseCents: 2_000, claimedActor: claimed },
          },
        ]);
      });

      it("a lifted block names the staff member who lifted it (§18)", async () => {
        const by = crypto.randomUUID();
        await deliver(
          authSecurityEvents["security.block_lifted"],
          { subjectType: "user", subjectId: user, kind: "frozen", liftedBy: by },
          { kind: "staff", id: by },
        );
        expect(await audit(user)).toEqual([
          {
            actor_kind: "staff",
            actor_id: by,
            action: "security.block_lifted",
            target_type: "user",
            target_id: user,
            before: null,
            after: { kind: "frozen", occurredAt: NOW },
          },
        ]);
        expect(await itemsOf(user)).toEqual([]);
      });

      it("never a whole phone number", async () => {
        const { id } = await deliver(authSecurityEvents["security.block_lifted"], {
          subjectType: "staff_phone",
          subjectId: PHONE,
          kind: "step_up",
        });
        expect(id).toBeDefined();
        const lines = await sql<{ line: string }>(
          "select to_jsonb(a)::text as line from admin.audit_log a",
        );
        expect(lines.some(({ line }) => line.includes("***0006"))).toBe(true);
        expect(lines.some(({ line }) => line.includes(PHONE.slice(1)))).toBe(false);
      });

      it("a changed payout account (D-036)", async () => {
        const vendorId = uuidv7();
        await deliver(walletPaymentsEvents["payout_account.changed"], {
          vendorId,
          changedAt: at(0),
        });
        expect(await audit(vendorId)).toMatchObject([
          { action: "payout_account.changed", target_type: "vendor" },
        ]);
      });

      it("a payout that failed, with a warn line; one that was sent leaves nothing here", async () => {
        const vendorId = uuidv7();
        const payout = {
          payoutId: uuidv7(),
          vendorId,
          amountCents: 12_345,
          period: { from: "2026-12-14", to: "2026-12-20" },
        };
        const lines = await logged(async () => {
          await deliver(walletPaymentsEvents["payout.sent"], payout);
          await deliver(walletPaymentsEvents["payout.failed"], {
            ...payout,
            reasonCode: "account_closed",
          });
        });
        expect(await audit(vendorId)).toMatchObject([
          {
            action: "payout.failed",
            target_type: "vendor",
            after: { payoutId: payout.payoutId, amountCents: 12_345, reasonCode: "account_closed" },
          },
        ]);
        expect(lines.filter((l) => l["level"] === "warn")).toMatchObject([
          { message: "payout.failed", vendorId, payoutId: payout.payoutId },
        ]);
      });

      it("a line from an event that waited says when it happened, beside when it was recorded", async () => {
        const caseId = uuidv7();
        const def = walletPaymentsEvents["chargeback.closed"];
        const waiting = envelope(def, { caseId, outcome: "lost", amountCents: 4_200 });
        advance(12 * DAY);
        await handle(waiting, queueOf(def));
        const lines = await sql("select at, after from admin.audit_log where target_id = $1", [
          caseId,
        ]);
        expect(lines).toMatchObject([
          { at: new Date(at(12 * DAY)), after: { outcome: "lost", occurredAt: NOW } },
        ]);
      });

      it("a closed chargeback, with its outcome", async () => {
        const caseId = uuidv7();
        await deliver(walletPaymentsEvents["chargeback.closed"], {
          caseId,
          outcome: "lost",
          amountCents: 4_200,
        });
        expect(await audit(caseId)).toMatchObject([
          { action: "chargeback.closed", after: { outcome: "lost", amountCents: 4_200 } },
        ]);
      });

      it("an order the platform paid extra for, or cancelled over the cap, each with a warn line (D-022)", async () => {
        const orderId = uuidv7();
        const lines = await logged(async () => {
          await deliver(orderBookingEvents["delivery.absorbed_over_cap"], {
            orderId,
            ref: "D12345",
            absorbedCents: 900,
            capCents: 500,
            cause: "no_reply",
          });
          advance(1_000);
          await deliver(orderBookingEvents["delivery.over_cap_cancelled"], {
            orderId,
            ref: "D12345",
            riseCents: 2_000,
            refundCents: 4_000,
            cause: "no_reply",
          });
        });
        expect((await audit(orderId)).map((l) => l.action)).toEqual([
          "delivery.absorbed_over_cap",
          "delivery.over_cap_cancelled",
        ]);
        expect(lines.filter((l) => l["level"] === "warn").map((l) => l["message"])).toEqual([
          "delivery.absorbed_over_cap",
          "delivery.over_cap_cancelled",
        ]);
      });
    });

    it("a redelivered event is handled once", async () => {
      const def = walletPaymentsEvents["refund.review_required"];
      const data = refund();
      const body = envelope(def, data);
      const queue = queueOf(def);
      expect([await handle(body, queue), await handle(body, queue)]).toEqual(["ack", "ack"]);
      expect(await itemsOf(data.refId)).toHaveLength(1);
    });

    it("takes the wallet's and auth-security's events from their own lanes only (D-058)", async () => {
      const inbox = "heydovo-staging-admin-service";
      const fake = envelope(authSecurityEvents["security.block_set"], {
        subjectType: "user",
        subjectId: user,
        kind: "sim_change",
      });
      expect(await handle(fake, inbox)).toBe("retry");
      expect(await handle(fake, `${inbox}-from-wallet`)).toBe("retry");
      expect(await itemsOf(user)).toEqual([]);
      const handoff = envelope(agentOrchestratorEvents["handoff.requested"], {
        userId: user,
        conversationId: uuidv7(),
        reason: "user_asked",
      });
      expect(await handle(handoff, `${inbox}-from-wallet`)).toBe("retry");
      // Refused, not recorded: the real one, on its lane, still counts.
      expect(await handle(fake, `${inbox}-from-auth-security`)).toBe("ack");
      expect(await itemsOf(user)).toHaveLength(1);
    });

    it("acknowledges the events it has nothing to do for yet, once each", async () => {
      const vendorId = uuidv7();
      const approved = await deliver(vendorServiceEvents["vendor.approved"], {
        vendorId,
        kind: "product",
        status: "approved",
      });
      const updated = await deliver(reviewsDisputesEvents["dispute.updated"], {
        disputeId: uuidv7(),
        refType: "order",
        refId: uuidv7(),
        vendorId,
        status: "open",
      });
      const changed = await deliver(adminServiceEvents["settings.changed"], {
        key: "serviceFeeCents",
      });
      expect([approved, updated, changed].map((d) => d.outcome)).toEqual(["ack", "ack", "ack"]);
      expect(await audit(vendorId)).toEqual([]);
    });

    describe("a conversation handed to a person", () => {
      let conversation: string;
      beforeEach(() => {
        conversation = uuidv7();
      });
      const requested = (reason: "user_asked" | "frustration" = "user_asked") =>
        envelope(agentOrchestratorEvents["handoff.requested"], {
          userId: user,
          conversationId: conversation,
          reason,
        });
      const ended = (reason: "user_ended" | "timed_out" = "user_ended") =>
        envelope(agentOrchestratorEvents["handoff.ended"], {
          userId: user,
          conversationId: conversation,
          reason,
        });
      const send = (body: unknown) => handle(body, "heydovo-staging-admin-service");
      const sessions = () =>
        sql(
          `select reason, end_reason, ended_at from admin.takeover_sessions
           where conversation_id = $1 order by requested_at, id`,
          [conversation],
        );

      it("waits for staff from the request until it ends", async () => {
        expect(await send(requested())).toBe("ack");
        expect(await sessions()).toMatchObject([{ reason: "user_asked", ended_at: null }]);
        advance(HOUR);
        expect(await send(ended("timed_out"))).toBe("ack");
        expect(await sessions()).toMatchObject([
          { end_reason: "timed_out", ended_at: new Date(at(HOUR)) },
        ]);
      });

      it("an ending that arrives before its request is remembered: the request closes at once", async () => {
        const first = requested();
        advance(1_000);
        const end = ended();
        expect(await send(end)).toBe("ack");
        expect(await sessions()).toEqual([]);
        advance(HOUR);
        expect(await send(first)).toBe("ack");
        expect(await sessions()).toMatchObject([
          { end_reason: "user_ended", ended_at: new Date(at(1_000)) },
        ]);
      });

      it("an ending that closed another request still counts for a late one", async () => {
        const [first, second] = [requested(), requested("frustration")];
        advance(1_000);
        await send(first);
        await send(ended());
        await send(second);
        expect((await sessions()).map((s) => s["end_reason"])).toEqual([
          "user_ended",
          "user_ended",
        ]);
      });

      it("a second ending of the same handoff is done, and never ends a newer request", async () => {
        await send(requested());
        advance(1_000);
        await send(ended("timed_out"));
        advance(1_000);
        expect(await send(ended("user_ended"))).toBe("ack");
        advance(1_000);
        await send(requested("frustration"));
        expect(await sessions()).toMatchObject([
          { reason: "user_asked", end_reason: "timed_out" },
          { reason: "frustration", ended_at: null },
        ]);
      });

      it("both at the same moment", async () => {
        const first = requested();
        advance(1_000);
        expect(await Promise.all([send(first), send(ended())])).toEqual(["ack", "ack"]);
        expect(await sessions()).toMatchObject([{ end_reason: "user_ended" }]);
      });

      it("a late ending never ends a newer request, one of the same moment included", async () => {
        const first = requested();
        advance(1_000);
        const end = ended();
        const second = requested("frustration");
        for (const body of [first, second, end]) expect(await send(body)).toBe("ack");
        expect(await sessions()).toMatchObject([
          { reason: "user_asked", end_reason: "user_ended" },
          { reason: "frustration", ended_at: null },
        ]);
      });

      describe("by a turn that ran again: the same request with another event id", () => {
        type Sent = ReturnType<typeof envelope>;
        const again = (event: Sent, laterMs: number, data: object = {}): Sent => ({
          ...event,
          id: uuidv7(),
          occurredAt: new Date(Date.parse(String(event["occurredAt"])) + laterMs).toISOString(),
          data: { ...(event["data"] as object), ...data },
        });
        const asked = () =>
          sql(
            `select id, reason, requested_at, end_reason from admin.takeover_sessions
             where conversation_id = $1`,
            [conversation],
          );
        /** Every order in which a queue can deliver them. */
        const orders = <T>(all: T[]): T[][] =>
          all.length < 2
            ? [all]
            : all.flatMap((one, i) =>
                orders([...all.slice(0, i), ...all.slice(i + 1)]).map((rest) => [one, ...rest]),
              );

        it("waits once in the list, also when both arrive at the same moment", async () => {
          const first = requested();
          const second = again(first, 1_000, { reason: "frustration" });
          expect(await Promise.all([send(first), send(second)])).toEqual(["ack", "ack"]);
          const [session, ...more] = await asked();
          expect(more).toEqual([]);
          expect(session).toMatchObject({ reason: "frustration", end_reason: null });
          // An id the contracts take, for the staff list that will name it.
          expect(Uuid.safeParse(session?.["id"]).success).toBe(true);
          expect(await send(again(first, 2_000))).toBe("ack");
          expect(await asked()).toMatchObject([
            { requested_at: new Date(at(2_000)), end_reason: null },
          ]);
        });

        it("another request of the same conversation is one of its own", async () => {
          await send(requested());
          await send(requested());
          expect(await asked()).toHaveLength(2);
        });

        it("the ending it repeats too never ends the request, in any order", async () => {
          // One turn ended the handoff before and asked for the next, twice.
          const [end, first] = [ended("timed_out"), requested()];
          const second = again(first, 1_000, { reason: "frustration" });
          const events = [end, first, again(end, 1_000), second];
          for (const order of orders(events)) {
            conversation = uuidv7();
            for (const event of order) {
              expect(await send(again(event, 0, { conversationId: conversation }))).toBe("ack");
            }
            expect(await asked()).toMatchObject([
              { requested_at: new Date(at(1_000)), reason: "frustration", end_reason: null },
            ]);
          }
        });

        it("what ended after it ends it, in any order", async () => {
          const first = requested();
          advance(5_000);
          const events = [first, again(first, 1_000), ended()];
          for (const order of orders(events)) {
            conversation = uuidv7();
            for (const event of order) {
              expect(await send(again(event, 0, { conversationId: conversation }))).toBe("ack");
            }
            expect(await asked()).toMatchObject([{ end_reason: "user_ended" }]);
          }
        });
      });
    });

    it("through the real local queues: the inbox and both lanes reach their handlers", async () => {
      const user = uuidv7();
      const caseId = uuidv7();
      const conversation = uuidv7();
      await bindings.FROM_AUTH_SECURITY.send(
        envelope(authSecurityEvents["security.block_set"], {
          subjectType: "user",
          subjectId: user,
          kind: "frozen",
          cause: "not_me",
        }),
      );
      await bindings.FROM_WALLET.send(
        envelope(walletPaymentsEvents["chargeback.closed"], {
          caseId,
          outcome: "lost",
          amountCents: 4_200,
        }),
      );
      await bindings.INBOX.send(
        envelope(agentOrchestratorEvents["handoff.requested"], {
          userId: user,
          conversationId: conversation,
          reason: "user_asked",
        }),
      );
      await vi.waitFor(
        async () => {
          expect(await itemsOf(user)).toMatchObject([{ kind: "not_me", status: "open" }]);
          expect(await audit(caseId)).toMatchObject([{ action: "chargeback.closed" }]);
          expect(
            await sql("select reason from admin.takeover_sessions where conversation_id = $1", [
              conversation,
            ]),
          ).toEqual([{ reason: "user_asked" }]);
        },
        { timeout: 40_000, interval: 500 },
      );
    });
  },
);
