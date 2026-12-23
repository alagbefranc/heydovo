import { authSecurityEvents, ReviewItemKind, walletPaymentsEvents } from "@heydovo/contracts";
import type { ReviewItem, StaffActor, StaffRole } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import type { z } from "zod";

import {
  AUDIT_INSERT_SQL,
  hyperdriveConnect,
  ITEM_ASSIGN_SQL,
  ITEM_LOCK_SQL,
  ITEM_RESOLVE_SQL,
  postgresTx,
  withActor,
} from "../../src/db";
import type { Queryable } from "../../src/db";
import { staffRole } from "../../src/deps";
import type { Deps } from "../../src/deps";
import { uuidv7 } from "../../src/lib/ids";
import { KINDS_BY_ROLE, reportOverdue } from "../../src/reviews";
import type { Actor } from "../../src/store";
import { depsFor } from "../../src/wiring";
import type { Integration } from "./global-setup";
import {
  advance,
  at,
  audit,
  call,
  DAY,
  deliver,
  HOUR,
  key,
  logged,
  refusal,
  runSweep,
  sql,
  staff,
  start,
  stop,
} from "./helpers";

/**
 * The review queue (docs/ALGORITHMS.md §18) through the real entrypoint and Postgres (as
 * `svc_admin_app` under RLS): who sees and works on which kinds, order and paging, assignment,
 * resolution, the audit line written with each change, and the overdue sweep.
 */

const setup: Integration = inject("integration");
type Item = z.output<typeof ReviewItem>;
interface Page {
  items: Item[];
  nextCursor?: string;
}

describe.skipIf(setup.skip !== undefined)(
  `the review queue, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    beforeEach(start);
    afterEach(stop);

    /** An item of `kind`, put in as the sweep and the events leave it; the n-th is due n hours on. */
    async function item(kind: string, n = 1, subjectId: string = uuidv7()): Promise<string> {
      const id = uuidv7();
      const phone = kind === "vendor_command_lock";
      await sql(
        `insert into admin.review_items (id, kind, subject_type, subject_id, opened_by, alarm, reason,
           sla_due_at, evidence_due_at, created_at)
         values ($1, $2, $3, $4, '{"kind": "system"}', 'test', 'A test.', $5, $6, $7)`,
        [
          id,
          kind,
          phone ? "staff_phone" : "user",
          phone ? "+15005550006" : subjectId,
          at(n * HOUR),
          kind === "chargeback" ? at(n * HOUR + 3 * DAY) : null,
          at(0),
        ],
      );
      return id;
    }
    /** One transaction as `actor` on the Worker's own connection, below the service's code. */
    const asActor = <T>(actor: Actor, work: (db: Queryable) => Promise<T>, access: "write") =>
      withActor(
        hyperdriveConnect(env.HYPERDRIVE, depsFor(env).logger(uuidv7())),
        actor,
        work,
        access,
      );
    const entry = (id: string) => ({
      actor: { kind: "staff" as const, id },
      action: "review_item.assigned",
      targetType: "review_item",
      targetId: uuidv7(),
      correlationId: uuidv7(),
      at: new Date(),
    });
    const line = (id: string) => [
      uuidv7(),
      "staff",
      id,
      "review_item.assigned",
      "review_item",
      uuidv7(),
      null,
      null,
      uuidv7(),
      at(0),
    ];
    const list = (actor: StaffActor, over: Record<string, unknown> = {}) =>
      call<Page>("listReviewItems", { actor, ...over });
    const assign = (actor: StaffActor, reviewItemId: string, assigneeId = actor.id, k = key()) =>
      call<Item>("assignReviewItem", { actor, reviewItemId, assigneeId, idempotencyKey: k });
    const resolve = (actor: StaffActor, reviewItemId: string, k = key()) =>
      call<Item>("resolveReviewItem", {
        actor,
        reviewItemId,
        resolution: "Called back, all fine.",
        idempotencyKey: k,
      });

    it("each role sees and works on its own kinds; the database agrees with the code", async () => {
      const ids = new Map<string, string>();
      for (const kind of ReviewItemKind.options) ids.set(kind, await item(kind));
      for (const role of ["owner", "support", "finance", "ops"] as StaffRole[]) {
        const actor = staff(role);
        const { items } = await list(actor, { page: { limit: 100 } });
        expect(items.map((i) => i.kind).sort(), role).toEqual([...KINDS_BY_ROLE[role]].sort());
        for (const [kind, id] of ids) {
          if (KINDS_BY_ROLE[role].includes(kind as never)) {
            expect((await assign(actor, id)).assigneeId, `${role} ${kind}`).toBe(actor.id);
          } else {
            expect(await refusal(assign(actor, id)), `${role} ${kind}`).toBe("NOT_FOUND");
            expect(await refusal(resolve(actor, id)), `${role} ${kind}`).toBe("NOT_FOUND");
            expect(await refusal(list(actor, { kind })), `${role} ${kind}`).toBe("FORBIDDEN");
          }
        }
      }
    });

    it("the code refuses another role's kind by itself, were the database ever to show it", async () => {
      const id = await item("chargeback");
      await sql("alter table admin.review_items disable row level security");
      try {
        expect(await refusal(assign(staff("support"), id))).toBe("FORBIDDEN");
        expect(await refusal(resolve(staff("ops"), id))).toBe("FORBIDDEN");
      } finally {
        await sql("alter table admin.review_items enable row level security");
      }
      expect(await sql("select status from admin.review_items where id = $1", [id])).toEqual([
        { status: "open" },
      ]);
      expect(await audit(id)).toEqual([]);
    });

    it("the database refuses it by itself too, and a change made in a colleague's name", async () => {
      const id = await item("chargeback");
      const as = (actor: StaffActor, text: string, values: unknown[]) =>
        asActor(staffRole(actor), (db) => db.query(text, values), "write");
      // No code guard here: the statements alone, as src/db.ts sends them.
      expect((await as(staff("support"), ITEM_LOCK_SQL, [id])).rows).toEqual([]);
      expect((await as(staff("ops"), ITEM_ASSIGN_SQL, [id, uuidv7()])).rows).toEqual([]);
      const [me, colleague] = [staff("finance"), staff("finance")];
      const done = (by: string) => as(me, ITEM_RESOLVE_SQL, [id, "Done.", by, at(0)]);
      await expect(done(colleague.id)).rejects.toMatchObject({ code: "42501" });
      expect((await done(me.id)).rows).toHaveLength(1);
    });

    it("lists the soonest deadline first, page after page, each item once", async () => {
      const wanted = [];
      for (const n of [3, 1, 2]) wanted[n - 1] = await item("not_me", n);
      // Two due at the same moment keep an order of their own.
      wanted.push(...[await item("not_me", 4), await item("not_me", 4)].sort());
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page: Page = await list(staff(), {
          page: { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
        });
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(seen).toEqual(wanted);
    });

    it("refuses a cursor it did not make", async () => {
      for (const cursor of ["x", btoa("not a date|not an id"), btoa(`${at(0)}|1' or '1'='1`)]) {
        expect(await refusal(list(staff(), { page: { cursor } }))).toBe("VALIDATION_FAILED");
      }
    });

    it("filters by status, by kind and by whose it is", async () => {
      const me = staff();
      const [mine, theirs, free, done] = [
        await item("not_me", 1),
        await item("sim_change", 2),
        await item("sim_change", 3),
        await item("not_me", 4),
      ];
      await assign(me, mine);
      await assign(me, theirs, crypto.randomUUID());
      await resolve(me, done);
      const ids = async (over: Record<string, unknown>) =>
        (await list(me, over)).items.map((i) => i.id);
      expect(await ids({ status: "open" })).toEqual([free]);
      expect(await ids({ status: "in_review" })).toEqual([mine, theirs]);
      expect(await ids({ kind: "sim_change" })).toEqual([theirs, free]);
      expect(await ids({ assignee: "me" })).toEqual([mine, done]);
      expect(await ids({ assignee: "none" })).toEqual([free]);
    });

    it("an item opened by an event reads back as the contract has it, its opener included", async () => {
      const user = uuidv7();
      await deliver(
        authSecurityEvents["security.block_set"],
        { subjectType: "user", subjectId: user, kind: "frozen", cause: "not_me" },
        { kind: "user", id: user },
      );
      const { items } = await list(staff());
      expect(items).toEqual([
        {
          id: expect.any(String) as string,
          kind: "not_me",
          subjectType: "user",
          subjectId: user,
          openedBy: { kind: "user", id: user },
          reason: expect.any(String) as string,
          status: "open",
          slaDueAt: at(4 * HOUR),
          createdAt: at(0),
        },
      ]);
    });

    it("taken, handed to a colleague, then resolved: each step on the audit log", async () => {
      const [me, colleague] = [staff(), staff()];
      const id = await item("not_me");
      expect(await assign(me, id)).toMatchObject({ status: "in_review", assigneeId: me.id });
      advance(1_000);
      expect(await assign(me, id, colleague.id)).toMatchObject({
        status: "in_review",
        assigneeId: colleague.id,
      });
      advance(HOUR);
      expect(await resolve(me, id)).toMatchObject({
        status: "resolved",
        assigneeId: colleague.id,
        resolution: "Called back, all fine.",
        resolvedAt: at(HOUR + 1_000),
      });
      const open = { status: "open" };
      const mine = { status: "in_review", assigneeId: me.id };
      const theirs = { status: "in_review", assigneeId: colleague.id };
      const done = { status: "resolved", assigneeId: colleague.id };
      expect(
        (await audit(id)).map((l) => [l.actor_kind, l.actor_id, l.action, l.before, l.after]),
      ).toEqual([
        ["staff", me.id, "review_item.assigned", open, mine],
        ["staff", me.id, "review_item.assigned", mine, theirs],
        ["staff", me.id, "review_item.resolved", theirs, done],
      ]);
    });

    it("an item nobody had becomes the one's who resolves it", async () => {
      const me = staff();
      expect(await resolve(me, await item("not_me"))).toMatchObject({ assigneeId: me.id });
    });

    it("a resolved item is not taken or resolved again; one that is not there is NOT_FOUND", async () => {
      const me = staff();
      const id = await item("not_me");
      await resolve(me, id);
      expect(await refusal(assign(me, id))).toBe("INVALID_TRANSITION");
      expect(await refusal(resolve(me, id))).toBe("INVALID_TRANSITION");
      expect(await refusal(assign(me, uuidv7()))).toBe("NOT_FOUND");
      expect(await audit(id)).toHaveLength(1);
    });

    it("a retry with the same key answers the same and changes nothing; another request is refused", async () => {
      const me = staff();
      const id = await item("not_me");
      const k = key();
      const first = await resolve(me, id, k);
      advance(HOUR);
      expect(await resolve(me, id, k)).toEqual(first);
      expect(await audit(id)).toHaveLength(1);
      expect(await refusal(resolve(me, await item("not_me"), k))).toBe("IDEMPOTENCY_KEY_REUSED");
    });

    it("a colleague's same key is their own request: never the first one's answer", async () => {
      const [me, colleague] = [staff(), staff()];
      const k = key();
      const mine = await resolve(me, await item("not_me"), k);
      const other = await item("not_me");
      expect(await resolve(colleague, other, k)).toMatchObject({
        id: other,
        assigneeId: colleague.id,
      });
      expect(await resolve(me, mine.id, k)).toEqual(mine);
    });

    it("two people at once: one resolves it, the other is told it is done", async () => {
      const id = await item("not_me");
      const outcomes = await Promise.allSettled([resolve(staff(), id), resolve(staff(), id)]);
      expect(outcomes.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({
        reason: { code: "INVALID_TRANSITION" },
      });
      expect(await audit(id)).toHaveLength(1);
    });

    it("a staff member cannot write an audit line themselves", async () => {
      for (const role of ["owner", "support", "finance", "ops"] as StaffRole[]) {
        const actor = staff(role);
        await expect(
          asActor(staffRole(actor), (db) => db.query(AUDIT_INSERT_SQL, line(actor.id)), "write"),
          role,
        ).rejects.toMatchObject({ code: "42501" });
      }
    });

    it("the line in a staff member's transaction names them, or the database refuses it", async () => {
      const [me, colleague] = [staff(), staff()];
      const target = uuidv7();
      const write = (id: string) =>
        asActor(
          staffRole(me),
          (db) => postgresTx(db, staffRole(me)).audit({ ...entry(id), targetId: target }),
          "write",
        );
      await expect(write(colleague.id)).rejects.toMatchObject({ code: "42501" });
      await write(me.id);
      expect(await audit(target)).toMatchObject([{ actor_kind: "staff", actor_id: me.id }]);
    });

    it("after a refused audit line the transaction is the staff member's again", async () => {
      const me = staff("ops");
      const context =
        "select ctx.actor_kind() as kind, ctx.staff_role() as role, ctx.user_id() as id";
      const [before, after] = await asActor(
        staffRole(me),
        async (db) => {
          const tx = postgresTx(db, staffRole(me));
          const first = (await db.query(context, [])).rows[0];
          await expect(
            tx.audit({ ...entry(me.id), action: "Not An Action" }),
          ).rejects.toMatchObject({
            code: "23514",
          });
          // The transaction is still usable, and nothing in it runs as system.
          return [first, (await db.query(context, [])).rows[0]];
        },
        "write",
      );
      expect(before).toEqual({ kind: "staff", role: "ops", id: me.id });
      expect(after).toEqual(before);
    });

    it("no audit line, no change: a failure inside the savepoint takes the whole transaction", async () => {
      const id = await item("not_me");
      await sql("alter table admin.audit_log add constraint it_refuses check (false) not valid");
      try {
        const lines = await logged(async () => {
          expect(await refusal(assign(staff(), id))).toBe("UNAVAILABLE");
        });
        // The audit insert itself failed (a check), after the item was changed.
        expect(lines).toMatchObject([{ method: "assignReviewItem", sqlState: "23514" }]);
        const opened = await deliver(walletPaymentsEvents["payout_account.changed"], {
          vendorId: uuidv7(),
          changedAt: at(0),
        });
        expect(opened.outcome).toBe("retry");
      } finally {
        await sql("alter table admin.audit_log drop constraint it_refuses");
      }
      expect(await sql("select status from admin.review_items where id = $1", [id])).toEqual([
        { status: "open" },
      ]);
      expect(await sql("select 1 from admin.idempotency")).toEqual([]);
    });

    describe("items past their deadline", () => {
      const REPORTS = ["review_item_overdue", "chargeback_evidence_due"];
      const only = (lines: Record<string, unknown>[]) =>
        lines.filter((l) => REPORTS.includes(String(l["message"])));
      const overdue = async () => only(await logged(runSweep));

      it("are reported by id and kind only, then once a day until they are resolved", async () => {
        const [late, soon, done] = [
          await item("not_me", 1),
          await item("not_me", 9),
          await item("not_me", 1),
        ];
        await resolve(staff(), done);
        expect(await overdue()).toEqual([]);
        advance(2 * HOUR);
        expect(await overdue()).toMatchObject([
          { level: "warn", message: "review_item_overdue", itemId: late, kind: "not_me" },
        ]);
        expect(await overdue()).toEqual([]);
        advance(8 * HOUR);
        expect(await overdue()).toMatchObject([{ itemId: soon }]);
        advance(16 * HOUR);
        expect(await overdue()).toMatchObject([{ itemId: late }]);
        await resolve(staff(), late);
        advance(8 * HOUR);
        expect(await overdue()).toMatchObject([{ itemId: soon }]);
        advance(48 * HOUR);
        expect(await overdue()).toMatchObject([{ itemId: soon }]);
      });

      it("a crash as the report is saved loses nothing: it is made again", async () => {
        const late = await item("not_me", 1);
        advance(2 * HOUR);
        const real = depsFor(env);
        const crashes = {
          ...real,
          store: {
            tx: async (...args: Parameters<typeof real.store.tx>) => {
              await real.store.tx(...args);
              throw new Error("the Worker stopped here");
            },
          },
        } as Deps;
        const lines = await logged(async () => {
          await reportOverdue(crashes, real.logger(uuidv7())).catch(() => undefined);
          await runSweep();
        });
        expect(only(lines)).toMatchObject([{ itemId: late }]);
      });

      it("a report that is not saved is made again at the next sweep", async () => {
        const late = await item("not_me", 1);
        advance(2 * HOUR);
        const real = depsFor(env);
        const fails = {
          ...real,
          store: {
            tx: (actor, work, access) =>
              real.store.tx(
                actor,
                async (tx) => {
                  await work(tx);
                  throw new Error("the commit failed");
                },
                access,
              ),
          },
        } as Deps;
        const lines = await logged(async () => {
          await reportOverdue(fails, real.logger(uuidv7())).catch(() => undefined);
          await runSweep();
        });
        expect(only(lines).filter((l) => l["itemId"] === late).length).toBeGreaterThanOrEqual(1);
        expect(await overdue()).toEqual([]);
      });

      it("a chargeback is reported again, at error, on the day of Stripe's deadline", async () => {
        const caseId = uuidv7();
        // Stripe's deadline: the evening of 10 January in Toronto (11 January in UTC).
        await deliver(walletPaymentsEvents["chargeback.opened"], {
          caseId,
          userId: uuidv7(),
          refType: "order",
          refId: uuidv7(),
          amountCents: 4_200,
          evidenceDueAt: "2027-01-11T02:00:00.000Z",
        });
        vi.setSystemTime(Date.parse("2027-01-10T04:45:00.000Z"));
        expect(await overdue()).toMatchObject([{ level: "warn", message: "review_item_overdue" }]);
        advance(10 * 60_000);
        expect(await overdue()).toEqual([]);
        // Midnight in Toronto: the day itself, long before a day has passed since the last one.
        vi.setSystemTime(Date.parse("2027-01-10T05:00:00.000Z"));
        expect(await overdue()).toMatchObject([
          { level: "error", message: "chargeback_evidence_due", kind: "chargeback" },
        ]);
        expect(await overdue()).toEqual([]);
        // Still open the day after: still reported.
        advance(24 * HOUR);
        expect(await overdue()).toHaveLength(1);
        await deliver(walletPaymentsEvents["chargeback.closed"], {
          caseId,
          outcome: "lost",
          amountCents: 4_200,
        });
        advance(24 * HOUR);
        expect(await overdue()).toEqual([]);
      });
    });

    it("logs no resolution, reason or phone number", async () => {
      const lines = await logged(async () => {
        const id = await item("vendor_command_lock");
        await resolve(staff("owner"), id);
        await refusal(resolve(staff("owner"), id));
      });
      expect(lines.length).toBeGreaterThan(0);
      expect(JSON.stringify(lines)).not.toMatch(/Called back|A test|5005550006/);
    });
  },
);
