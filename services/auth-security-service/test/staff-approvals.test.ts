import type { BlockKind, StaffRole } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { STAFF_APPROVAL_HOURS } from "../src/staff-approvals";
import {
  block,
  claimsFor,
  meta,
  newSigningKey,
  NOW,
  NOW_S,
  sha256HexOf,
  signEs256,
  testDeps,
} from "./helpers";
import type { TestDeps } from "./helpers";

/**
 * Staff approvals (docs/ALGORITHMS.md §20, D-026, AUTH.md §4 and §7): `approveStaffAction` (the
 * admin portal, through api-gateway, the staff session the proof) and `redeemStaffApprovals` (the
 * wallet's), through the handler frame, against the in-memory store with the rules of src/db.ts.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const ORDER = "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const OTHER_ORDER = "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c";

interface Staff {
  staffId: string;
  jwt: string;
}

async function staffMember(
  d: TestDeps,
  role: StaffRole = "support",
  totpAgoS = 120,
): Promise<Staff> {
  const staffId = crypto.randomUUID();
  d.store.staff.push({ authUserId: staffId, role, email: `${staffId.slice(0, 8)}@heydovo.test` });
  const jwt = await signEs256(
    d.key,
    claimsFor(staffId, {
      amr: [{ method: "totp", timestamp: NOW_S - totpAgoS }],
      iat: NOW_S - 60,
    }),
  );
  return { staffId, jwt };
}

const refund = (amountCents: number, refId = ORDER) => ({
  action: "refund" as const,
  refType: "order" as const,
  refId,
  amountCents,
});

let keys = 0;
const nextKey = () => `approve:key-${String(++keys).padStart(4, "0")}`;

function approve(d: TestDeps, staff: Staff, bound: Record<string, unknown>, key = nextKey()) {
  return createHandlers(d).approveStaffAction(
    { staffJwt: staff.jwt, idempotencyKey: key, ...bound },
    meta(),
  ) as Promise<{ approvalId: string; expiresAt: string }>;
}

function redeem(d: TestDeps, approvalIds: string[], bound: Record<string, unknown>, key: string) {
  return createHandlers(d).redeemStaffApprovals(
    { approvalIds, bound, idempotencyKey: key },
    meta(),
  ) as Promise<{ approved: true; staffIds: string[] }>;
}

describe("approveStaffAction", () => {
  it("records an approval bound to the staff member, action, ref and amount, 24 hours, only its hash kept", async () => {
    const d = await testDeps();
    const staff = await staffMember(d, "finance");
    const out = await approve(d, staff, refund(4250));
    expect(out.approvalId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(out.expiresAt).toBe(new Date(NOW + STAFF_APPROVAL_HOURS * HOUR).toISOString());
    expect(STAFF_APPROVAL_HOURS).toBe(24);
    expect(d.pinStore.staffApprovals).toHaveLength(1);
    const row = d.pinStore.staffApprovals[0];
    expect(row).toMatchObject({
      staffId: staff.staffId,
      action: "refund",
      refType: "order",
      refId: ORDER,
      amountCents: 4250,
      approvalHash: await sha256HexOf(out.approvalId),
    });
    expect(JSON.stringify(d.pinStore.staffApprovals)).not.toContain(out.approvalId);
    expect(d.logs.join("\n")).not.toContain(out.approvalId);
  });

  it.each(["owner", "finance", "support"] as const)("is open to %s", async (role) => {
    const d = await testDeps();
    await expect(approve(d, await staffMember(d, role), refund(100))).resolves.toBeDefined();
  });

  it("refuses ops, a stranger's session and a 2FA older than 10 minutes, writing nothing", async () => {
    const d = await testDeps();
    await expect(approve(d, await staffMember(d, "ops"), refund(100))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const stranger = await signEs256(await newSigningKey(), claimsFor(crypto.randomUUID()));
    await expect(approve(d, { staffId: "", jwt: stranger }, refund(100))).rejects.toMatchObject({
      code: "SESSION_INVALID",
    });
    await expect(
      approve(d, await staffMember(d, "owner", 10 * 60 + 1), refund(100)),
    ).rejects.toMatchObject({ code: "TWO_FACTOR_REQUIRED" });
    await expect(
      approve(d, await staffMember(d, "owner", 10 * 60), refund(100)),
    ).resolves.toBeDefined();
    expect(d.pinStore.staffApprovals).toHaveLength(1);
  });

  it("binds each action to its kind of ref: a refund needs an amount, a lift none", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    for (const bound of [
      { action: "refund", refType: "order", refId: ORDER },
      { action: "refund", refType: "user", refId: ORDER, amountCents: 100 },
      { action: "lift_block", refType: "order", refId: ORDER },
      { action: "lift_block", refType: "block", refId: ORDER, amountCents: 100 },
      { action: "close_wallet", refType: "order", refId: ORDER },
      { action: "chargeback_evidence", refType: "user", refId: ORDER },
    ]) {
      await expect(approve(d, staff, bound)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(d.pinStore.staffApprovals).toHaveLength(0);
  });

  it("a lift approval names an active block that staff may lift", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    const add = (kind: BlockKind, extra = {}) => {
      const row = block({ kind, subjectId: uuidv7(), ...extra });
      d.store.blocks.push(row);
      return row;
    };
    const lift = (blockId: string) => ({ action: "lift_block", refType: "block", refId: blockId });
    await expect(approve(d, staff, lift(uuidv7()))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const ended = add("frozen", { until: new Date(NOW - 1) });
    await expect(approve(d, staff, lift(ended.id))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const lifted = add("frozen", { liftedAt: new Date(NOW - 1) });
    await expect(approve(d, staff, lift(lifted.id))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const cap = add("post_reset_cap", { until: new Date(NOW + HOUR) });
    await expect(approve(d, staff, lift(cap.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    const frozen = add("frozen");
    await expect(approve(d, staff, lift(frozen.id))).resolves.toBeDefined();
  });

  it("mints no lift approval liftBlock would never use: one-person blocks and a SIM-change block (review fix 9)", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    const lift = (blockId: string) => ({ action: "lift_block", refType: "block", refId: blockId });
    for (const row of [
      block({ kind: "inactive_reset", subjectId: uuidv7() }),
      block({ kind: "sim_change", subjectId: uuidv7(), until: new Date(NOW + 60 * HOUR) }),
      block({
        kind: "step_up",
        subjectType: "staff_phone",
        subjectId: "+14165550199",
        until: new Date(NOW + HOUR),
      }),
    ]) {
      d.store.blocks.push(row);
      await expect(approve(d, staff, lift(row.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(d.pinStore.staffApprovals).toHaveLength(0);
  });

  it("a same-key repeat is refused as already approved, never re-issued: the first id stays valid (D-088 item 3)", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    const first = await approve(d, staff, refund(100), "approve:retry-01");
    d.clock.advance(MIN);
    await expect(approve(d, staff, refund(100), "approve:retry-01")).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    await expect(approve(d, staff, refund(200), "approve:retry-01")).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(d.pinStore.staffApprovals).toHaveLength(1);
    expect(d.pinStore.staffApprovals[0]?.approvalHash).toBe(await sha256HexOf(first.approvalId));
    await expect(
      redeem(d, [first.approvalId], refund(100), "hold:key-0001"),
    ).resolves.toMatchObject({ approved: true });
    await expect(approve(d, staff, refund(100), "approve:retry-01")).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    // Another staff member's same key is their own.
    await expect(
      approve(d, await staffMember(d), refund(100), "approve:retry-01"),
    ).resolves.toBeDefined();
  });
});

describe("redeemStaffApprovals", () => {
  it("answers yes once for a live approval bound to exactly this, with who approved; a retry with the same key gets the same answer", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    const { approvalId } = await approve(d, staff, refund(4250));
    await expect(redeem(d, [approvalId], refund(4250), "hold:key-0001")).resolves.toEqual({
      approved: true,
      staffIds: [staff.staffId],
    });
    await expect(redeem(d, [approvalId], refund(4250), "hold:key-0001")).resolves.toEqual({
      approved: true,
      staffIds: [staff.staffId],
    });
    await expect(redeem(d, [approvalId], refund(4250), "hold:key-0002")).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
    await expect(redeem(d, [approvalId], refund(4251), "hold:key-0001")).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
  });

  it("binds the redeem key to its ids: the same key with other ids is IDEMPOTENCY_KEY_REUSED (review fix 7)", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    const first = await approve(d, staff, refund(100));
    await redeem(d, [first.approvalId], refund(100), "hold:key-0005");
    const other = await approve(d, staff, refund(100, OTHER_ORDER));
    await expect(
      redeem(d, [other.approvalId], refund(100, OTHER_ORDER), "hold:key-0005"),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    // The other approval was not spent by the refusal.
    await expect(
      redeem(d, [other.approvalId], refund(100, OTHER_ORDER), "hold:key-0006"),
    ).resolves.toMatchObject({ approved: true });
  });

  it("refuses an unknown id, another amount, ref, ref type or action, and an expired approval", async () => {
    const d = await testDeps();
    const staff = await staffMember(d);
    const { approvalId } = await approve(d, staff, refund(4250));
    const unknown = "Z".repeat(22);
    for (const [ids, bound] of [
      [[unknown], refund(4250)],
      [[approvalId], refund(4000)],
      [[approvalId], refund(4250, OTHER_ORDER)],
      [[approvalId], { ...refund(4250), refType: "booking" }],
      [[approvalId], { action: "close_wallet", refType: "user", refId: ORDER, amountCents: 4250 }],
      [[approvalId], { action: "refund", refType: "order", refId: ORDER }],
    ] as const) {
      await expect(redeem(d, [...ids], bound, "hold:key-0003")).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
    }
    d.clock.advance(STAFF_APPROVAL_HOURS * HOUR);
    await expect(redeem(d, [approvalId], refund(4250), "hold:key-0003")).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
  });

  it("above the threshold needs two staff members: one is not enough, the same person twice is not two", async () => {
    const d = await testDeps();
    const a = await staffMember(d, "finance");
    const b = await staffMember(d, "owner");
    const big = refund(10_001);
    const one = await approve(d, a, big);
    await expect(redeem(d, [one.approvalId], big, "hold:key-0010")).rejects.toMatchObject({
      code: "STAFF_APPROVAL_REQUIRED",
    });
    const again = await approve(d, a, big);
    await expect(
      redeem(d, [one.approvalId, again.approvalId], big, "hold:key-0011"),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(
      redeem(d, [one.approvalId, one.approvalId], big, "hold:key-0012"),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const second = await approve(d, b, big);
    await expect(
      redeem(d, [one.approvalId, second.approvalId], big, "hold:key-0013"),
    ).resolves.toEqual({ approved: true, staffIds: [a.staffId, b.staffId] });
    // Above the threshold, two support members are not enough: one must be finance or owner (D-088 item 1).
    const s1 = await staffMember(d, "support");
    const s2 = await staffMember(d, "support");
    const big2 = refund(10_001, OTHER_ORDER);
    const x1 = await approve(d, s1, big2);
    const x2 = await approve(d, s2, big2);
    await expect(
      redeem(d, [x1.approvalId, x2.approvalId], big2, "hold:key-0015"),
    ).rejects.toMatchObject({ code: "STAFF_APPROVAL_REQUIRED" });
    const x3 = await approve(d, a, big2);
    await expect(
      redeem(d, [x1.approvalId, x3.approvalId], big2, "hold:key-0016"),
    ).resolves.toMatchObject({ staffIds: [s1.staffId, a.staffId] });
    // At the threshold, one is enough.
    const exact = await approve(d, a, refund(10_000, OTHER_ORDER));
    await expect(
      redeem(d, [exact.approvalId], refund(10_000, OTHER_ORDER), "hold:key-0014"),
    ).resolves.toMatchObject({ approved: true });
  });

  it("a refusal redeems nothing: a good approval next to a bad one stays usable", async () => {
    const d = await testDeps();
    const a = await staffMember(d);
    const good = await approve(d, a, refund(500));
    await expect(
      redeem(d, [good.approvalId, "Y".repeat(22)], refund(500), "hold:key-0020"),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const big = refund(20_000);
    const lone = await approve(d, a, big);
    await expect(redeem(d, [lone.approvalId], big, "hold:key-0021")).rejects.toMatchObject({
      code: "STAFF_APPROVAL_REQUIRED",
    });
    await expect(redeem(d, [good.approvalId], refund(500), "hold:key-0022")).resolves.toBeDefined();
    const b = await staffMember(d, "finance");
    const other = await approve(d, b, big);
    await expect(
      redeem(d, [lone.approvalId, other.approvalId], big, "hold:key-0023"),
    ).resolves.toBeDefined();
  });

  it("counts what each staff member approved alone in 24 hours: past the daily cap one approval is not enough (D-026)", async () => {
    const d = await testDeps();
    const a = await staffMember(d, "support");
    const b = await staffMember(d, "finance");
    // $450 approved alone, in five refunds.
    for (let i = 0; i < 5; i++) {
      const order = uuidv7();
      const { approvalId } = await approve(d, a, refund(9_000, order));
      await redeem(d, [approvalId], refund(9_000, order), `hold:solo-${i}000`);
    }
    // Two-person refunds do not count toward anyone's solo total.
    const pair = refund(15_000, uuidv7());
    const p1 = await approve(d, a, pair);
    const p2 = await approve(d, b, pair);
    await redeem(d, [p1.approvalId, p2.approvalId], pair, "hold:pair-0001");

    // $50 more alone reaches the cap exactly: allowed. Then $0.01 more alone is past it.
    const atCap = refund(5_000, uuidv7());
    const c1 = await approve(d, a, atCap);
    await expect(redeem(d, [c1.approvalId], atCap, "hold:cap-00001")).resolves.toBeDefined();
    const past = refund(1, uuidv7());
    const c2 = await approve(d, a, past);
    await expect(redeem(d, [c2.approvalId], past, "hold:cap-00002")).rejects.toMatchObject({
      code: "STAFF_APPROVAL_REQUIRED",
    });
    // With a second approver it goes through, and b's own solo total is untouched.
    const c3 = await approve(d, b, past);
    await expect(
      redeem(d, [c2.approvalId, c3.approvalId], past, "hold:cap-00003"),
    ).resolves.toBeDefined();
    // 24 hours after the first solo refunds, they no longer count.
    d.clock.advance(24 * HOUR + 1);
    const later = refund(100, uuidv7());
    const c4 = await approve(d, await reSign(d, a), later);
    await expect(redeem(d, [c4.approvalId], later, "hold:cap-00004")).resolves.toBeDefined();
  });

  it("an approver who no longer holds an approving role no longer counts", async () => {
    const d = await testDeps();
    const a = await staffMember(d, "support");
    const { approvalId } = await approve(d, a, refund(100));
    const record = d.store.staff.find((row) => row.authUserId === a.staffId);
    if (record === undefined) throw new Error("no record");
    record.role = "ops";
    await expect(redeem(d, [approvalId], refund(100), "hold:key-0030")).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
    d.store.staff.splice(d.store.staff.indexOf(record), 1);
    await expect(redeem(d, [approvalId], refund(100), "hold:key-0030")).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
  });

  it("never redeems a lift approval for the wallet; close_wallet and chargeback_evidence need two, one finance or owner (D-088 item 2)", async () => {
    const d = await testDeps();
    const a = await staffMember(d);
    const s2 = await staffMember(d, "support");
    const f = await staffMember(d, "finance");
    const frozen = block({ kind: "frozen", subjectId: uuidv7() });
    d.store.blocks.push(frozen);
    const lift = { action: "lift_block", refType: "block", refId: frozen.id };
    const liftApproval = await approve(d, a, lift);
    await expect(redeem(d, [liftApproval.approvalId], lift, "hold:key-0040")).rejects.toMatchObject(
      { code: "APPROVAL_INVALID" },
    );
    for (const [i, bound] of [
      { action: "close_wallet", refType: "user", refId: uuidv7(), amountCents: 12_345 },
      { action: "chargeback_evidence", refType: "chargeback", refId: uuidv7() },
    ].entries()) {
      const one = await approve(d, a, bound);
      await expect(redeem(d, [one.approvalId], bound, `hold:key-005${i}`)).rejects.toMatchObject({
        code: "STAFF_APPROVAL_REQUIRED",
      });
      const support = await approve(d, s2, bound);
      await expect(
        redeem(d, [one.approvalId, support.approvalId], bound, `hold:key-006${i}`),
      ).rejects.toMatchObject({ code: "STAFF_APPROVAL_REQUIRED" });
      const finance = await approve(d, f, bound);
      await expect(
        redeem(d, [one.approvalId, finance.approvalId], bound, `hold:key-007${i}`),
      ).resolves.toMatchObject({ staffIds: [a.staffId, f.staffId] });
    }
  });
});

/** The same staff member signing in again (a fresh 2FA at the clock's now). */
async function reSign(d: TestDeps, staff: Staff): Promise<Staff> {
  const nowS = Math.floor(d.clock.now() / 1000);
  const jwt = await signEs256(
    d.key,
    claimsFor(staff.staffId, {
      amr: [{ method: "totp", timestamp: nowS - 60 }],
      iat: nowS - 30,
      exp: nowS + 3000,
    }),
  );
  return { staffId: staff.staffId, jwt };
}
