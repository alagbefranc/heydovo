import type { BlockKind } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { liftRule } from "../src/lift-rules";
import { uuidv7 } from "../src/lib/ids";
import { pinStateFromTable } from "../src/sources";
import {
  addLink,
  block,
  claimsFor,
  meta,
  newSigningKey,
  NOW,
  signEs256,
  testDeps,
} from "./helpers";
import type { TestDeps } from "./helpers";
import { pinRow } from "./pin-helpers";

/**
 * freeze, unfreeze and liftBlock (docs/ALGORITHMS.md §18; D-035, D-047, D-059, D-081 C5), through
 * the handler frame. The hasher is the counting fake, so a test can prove a refusal spent no hashing.
 */

const PIN = "482913";
const MIN = 60_000;
const HOUR = 60 * MIN;

async function deps(): Promise<TestDeps> {
  const d = await testDeps();
  d.pinStates = pinStateFromTable(d.pinStore);
  return d;
}

function withPin(d: TestDeps, overrides: Parameters<typeof pinRow>[2] = {}): string {
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN, overrides));
  return userId;
}

const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

async function notMeLink(d: TestDeps, userId: string) {
  return addLink(d.store, {
    userId,
    purpose: "not_me",
    ...noRef,
    expiresAt: new Date(NOW + 72 * HOUR),
  });
}

async function unfreezeLink(d: TestDeps, userId: string, otp = true) {
  return addLink(d.store, {
    userId,
    purpose: "unfreeze",
    ...noRef,
    expiresAt: new Date(d.clock.now() + 30 * MIN),
    otpVerifiedAt: otp ? new Date(d.clock.now() - 1000) : undefined,
  });
}

const types = (d: TestDeps) => d.pinStore.outbox.map((e) => e.type);

describe("freeze (the not_me page)", () => {
  it("freezes once, voids open PIN and payment links and approvals, and says so", async () => {
    const d = await deps();
    const userId = withPin(d);
    const approve = await addLink(d.store, {
      userId,
      purpose: "pin_approve",
      expiresAt: new Date(NOW + 10 * MIN),
    });
    const topup = await addLink(d.store, {
      userId,
      purpose: "topup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    const track = await addLink(d.store, {
      userId,
      purpose: "track",
      expiresAt: new Date(NOW + HOUR),
    });
    const unfreeze = await unfreezeLink(d, userId, false);
    d.pinStore.approvals.push({
      id: uuidv7(),
      approvalHash: "a".repeat(64),
      linkId: uuidv7(),
      userId,
      refType: "order",
      refId: uuidv7(),
      amountCents: 100,
      summaryHash: "b".repeat(64),
      pointsUsed: 0,
      savedCardId: undefined,
      createdAt: new Date(NOW),
      expiresAt: new Date(NOW + 10 * MIN),
      redeemedAt: undefined,
      redeemKey: undefined,
      voidedAt: undefined,
    });
    const { token, link } = await notMeLink(d, userId);

    await expect(createHandlers(d).freeze({ linkToken: token }, meta())).resolves.toEqual({
      frozen: "account",
    });
    const frozen = d.store.blocks.filter((b) => b.kind === "frozen" && b.subjectId === userId);
    expect(frozen).toHaveLength(1);
    expect(d.pinStore.blockMeta.get(frozen[0]?.id ?? "")?.cause).toBe("not_me");
    expect(link.usedAt).toBeDefined();
    expect(approve.link.usedAt).toBeDefined();
    expect(topup.link.usedAt).toBeDefined();
    expect(track.link.usedAt).toBeUndefined();
    expect(unfreeze.link.usedAt).toBeUndefined();
    expect(d.pinStore.approvals[0]?.voidedAt).toBeDefined();
    expect(types(d)).toEqual(["security.block_set"]);
    // The cause tells user-service to remove PIN-linked WhatsApp identities (D-106).
    expect(d.pinStore.outbox[0]?.data).toEqual({
      subjectType: "user",
      subjectId: userId,
      kind: "frozen",
      cause: "not_me",
    });
    expect(d.pinStore.securityEvents.map((e) => e.kind)).toEqual(["frozen"]);
    // The link is used once; a second tap changes nothing.
    await expect(createHandlers(d).freeze({ linkToken: token }, meta())).rejects.toMatchObject({
      code: "LINK_USED",
    });
  });

  it("an already Frozen account is frozen once; a wrong-purpose or expired link freezes nothing", async () => {
    const d = await deps();
    const userId = withPin(d);
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, userId)).token }, meta());
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, userId)).token }, meta());
    expect(d.store.blocks.filter((b) => b.kind === "frozen")).toHaveLength(1);
    const other = uuidv7();
    const wrong = await unfreezeLink(d, other);
    await expect(
      createHandlers(d).freeze({ linkToken: wrong.token }, meta()),
    ).rejects.toMatchObject({
      code: "LINK_INVALID",
    });
    const old = await notMeLink(d, other);
    old.link.expiresAt = new Date(NOW - 1);
    await expect(createHandlers(d).freeze({ linkToken: old.token }, meta())).rejects.toMatchObject({
      code: "LINK_EXPIRED",
    });
    expect(d.store.blocks.some((b) => b.subjectId === other)).toBe(false);
  });

  it("takes only the link: a button token or a typed code freezes nothing here", async () => {
    const d = await deps();
    await expect(
      createHandlers(d).freeze({ buttonToken: "B".repeat(22) }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      createHandlers(d).freeze({ phoneE164: "+14165550173", code: "4F9" }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(d.store.blocks).toHaveLength(0);
  });
});

describe("unfreeze (the owner's own)", () => {
  async function frozenUser(d: TestDeps, overrides: Parameters<typeof pinRow>[2] = {}) {
    const userId = withPin(d, overrides);
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, userId)).token }, meta());
    d.pinStore.outbox.length = 0;
    return userId;
  }
  const unfreeze = (d: TestDeps, token: string, pin = PIN) =>
    createHandlers(d).unfreeze({ token, pin }, meta());

  it("link + one-time code + PIN lifts the owner's own freeze, once", async () => {
    const d = await deps();
    const userId = await frozenUser(d);
    const { token, link } = await unfreezeLink(d, userId);
    await expect(unfreeze(d, token)).resolves.toEqual({ ok: true });
    expect(d.store.blocks.find((b) => b.kind === "frozen")?.liftedAt).toBeDefined();
    expect(link.usedAt).toBeDefined();
    expect(types(d)).toEqual(["security.block_lifted"]);
    expect(d.pinStore.outbox[0]?.data).toEqual({
      subjectType: "user",
      subjectId: userId,
      kind: "frozen",
    });
    expect(d.pinStore.securityEvents.at(-1)?.kind).toBe("unfrozen");
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("needs the one-time code first, and refuses before hashing", async () => {
    const d = await deps();
    const userId = await frozenUser(d);
    const { token } = await unfreezeLink(d, userId, false);
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "OTP_REQUIRED" });
    expect(d.hasher.verifies).toBe(0);
  });

  it("a wrong PIN counts toward the lock and leaves the link usable", async () => {
    const d = await deps();
    const userId = await frozenUser(d);
    const { token, link } = await unfreezeLink(d, userId);
    for (let i = 0; i < 4; i += 1) {
      await expect(unfreeze(d, token, "590417")).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    }
    await expect(unfreeze(d, token, "590417")).rejects.toMatchObject({ code: "PIN_LOCKED" });
    expect(link.usedAt).toBeUndefined();
    expect(types(d)).toEqual([
      "pin.failed",
      "pin.failed",
      "pin.failed",
      "pin.failed",
      "security.block_set",
      "pin.locked",
    ]);
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "PIN_LOCKED" });
    expect(d.store.blocks.find((b) => b.kind === "frozen")?.liftedAt).toBeUndefined();
  });

  it.each([["post_reset_cap"], ["sim_change"], ["inactive_reset"]] as const)(
    "is refused while a %s block is active (D-047): staff only",
    async (kind) => {
      const d = await deps();
      const userId = await frozenUser(d);
      d.store.blocks.push(block({ kind, subjectId: userId, until: new Date(NOW + HOUR) }));
      const { token } = await unfreezeLink(d, userId);
      await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
      expect(d.hasher.verifies).toBe(0);
    },
  );

  it("lifts only the owner's own freeze: any other freeze, or none, is not liftable", async () => {
    const d = await deps();
    const userId = await frozenUser(d);
    // A freeze of another cause (staff, a chargeback: not settable yet, unknown cause here).
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    const { token } = await unfreezeLink(d, userId);
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
    const free = withPin(d);
    const other = await unfreezeLink(d, free);
    await expect(unfreeze(d, other.token)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
    expect(d.hasher.verifies).toBe(0);
  });

  it("refuses an exposed PIN (RESET_REQUIRED) and a user without a PIN, before hashing", async () => {
    const d = await deps();
    const exposed = await frozenUser(d, { resetRequiredAt: new Date(NOW - HOUR) });
    await expect(unfreeze(d, (await unfreezeLink(d, exposed)).token)).rejects.toMatchObject({
      code: "BLOCK_NOT_LIFTABLE",
    });
    await expect(unfreeze(d, (await unfreezeLink(d, uuidv7())).token)).rejects.toMatchObject({
      code: "BLOCK_NOT_LIFTABLE",
    });
    expect(d.hasher.verifies).toBe(0);
  });
});

describe("liftBlock (staff)", () => {
  async function world(role: "owner" | "support" | "finance" | "ops" = "support") {
    const d = await deps();
    const staffId = crypto.randomUUID();
    d.store.staff.push({ authUserId: staffId, role, email: `${role}.person@heydovo.test` });
    const staffJwt = await signEs256(d.key, claimsFor(staffId));
    return { d, staffId, staffJwt };
  }
  function lift(
    d: TestDeps,
    staffJwt: string,
    blockId: string,
    extra: Record<string, unknown> = {},
  ) {
    return createHandlers(d).liftBlock(
      {
        staffJwt,
        blockId,
        reason: "Checked with the customer",
        identityCheck: { passed: true, checks: ["card last 4"] },
        idempotencyKey: "lift:key-0001",
        ...extra,
      },
      meta(),
    );
  }
  function add(
    d: TestDeps,
    kind: BlockKind,
    extra: Parameters<typeof block>[0] extends infer T ? Partial<T> : never = {},
  ) {
    const row = block({ kind, subjectId: uuidv7(), until: new Date(NOW + HOUR), ...extra });
    d.store.blocks.push(row);
    return row;
  }

  it("lifts an inactive_reset block after the identity check, with a reason, and says who", async () => {
    const { d, staffId, staffJwt } = await world();
    const row = add(d, "inactive_reset", { until: undefined });
    await expect(lift(d, staffJwt, row.id)).resolves.toEqual({ ok: true });
    expect(row.liftedAt).toBeDefined();
    expect(d.pinStore.blockMeta.get(row.id)).toMatchObject({
      liftedBy: staffId,
      reason: "Checked with the customer",
    });
    expect(d.pinStore.outbox.map((e) => [e.type, e.data, e.actor])).toEqual([
      [
        "security.block_lifted",
        {
          subjectType: "user",
          subjectId: row.subjectId,
          kind: "inactive_reset",
          liftedBy: staffId,
        },
        { kind: "staff", id: staffId, via: "admin_portal" },
      ],
    ]);
    expect(d.pinStore.securityEvents[0]).toMatchObject({ kind: "block_lifted" });
    // A retry by the same person with the same key: yes again, nothing more written.
    await expect(lift(d, staffJwt, row.id)).resolves.toEqual({ ok: true });
    expect(d.pinStore.outbox).toHaveLength(1);
  });

  it.each(["post_reset_cap", "locked", "reset_required"] as const)(
    "never lifts %s",
    async (kind) => {
      const { d, staffJwt } = await world("owner");
      const row = add(d, kind);
      await expect(lift(d, staffJwt, row.id)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
      expect(row.liftedAt).toBeUndefined();
    },
  );

  /** Another staff member's approval, recorded by approveStaffAction (fresh 2FA). */
  async function approvalBy(d: TestDeps, bound: Record<string, unknown>, role = "finance") {
    const other = crypto.randomUUID();
    d.store.staff.push({
      authUserId: other,
      role: role as "finance",
      email: `${other.slice(0, 8)}@heydovo.test`,
    });
    const staffJwt = await signEs256(d.key, claimsFor(other));
    const out = (await createHandlers(d).approveStaffAction(
      { staffJwt, idempotencyKey: `approve:${other.slice(0, 8)}`, ...bound },
      meta(),
    )) as { approvalId: string };
    return { approvalId: out.approvalId, staffId: other };
  }
  const liftOf = (blockId: string) => ({ action: "lift_block", refType: "block", refId: blockId });

  it("lifts a freeze with a second staff member's approval, once; the approval is then spent", async () => {
    const { d, staffJwt } = await world();
    const row = add(d, "frozen", { until: undefined });
    await expect(lift(d, staffJwt, row.id)).rejects.toMatchObject({
      code: "STAFF_APPROVAL_REQUIRED",
    });
    const { approvalId, staffId: approver } = await approvalBy(d, liftOf(row.id));
    await expect(lift(d, staffJwt, row.id, { approvalIds: [approvalId] })).resolves.toEqual({
      ok: true,
    });
    expect(row.liftedAt).toBeDefined();
    expect(d.pinStore.staffApprovals[0]).toMatchObject({
      redeemKey: "lift:key-0001",
      redeemedWith: 1,
    });
    expect(d.pinStore.securityEvents.at(-1)?.detail).toMatchObject({
      secondApproval: true,
      approvedBy: [approver],
    });
    // The same lift retried: yes again. The approval cannot lift anything else.
    await expect(lift(d, staffJwt, row.id, { approvalIds: [approvalId] })).resolves.toEqual({
      ok: true,
    });
    const next = add(d, "frozen", { until: undefined });
    await expect(
      lift(d, staffJwt, next.id, { approvalIds: [approvalId], idempotencyKey: "lift:key-0002" }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect(next.liftedAt).toBeUndefined();
  });

  it("never counts the lifter's own approval, another block's, or another action's", async () => {
    const { d, staffId, staffJwt } = await world();
    const row = add(d, "frozen", { until: undefined });
    // The lifter's own approval (approveStaffAction with their own session).
    const own = (await createHandlers(d).approveStaffAction(
      { staffJwt, idempotencyKey: "approve:own-0001", ...liftOf(row.id) },
      meta(),
    )) as { approvalId: string };
    expect(d.pinStore.staffApprovals[0]?.staffId).toBe(staffId);
    await expect(
      lift(d, staffJwt, row.id, { approvalIds: [own.approvalId] }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const other = add(d, "frozen", { until: undefined });
    const elsewhere = await approvalBy(d, liftOf(other.id));
    await expect(
      lift(d, staffJwt, row.id, { approvalIds: [elsewhere.approvalId] }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const refundApproval = await approvalBy(d, {
      action: "refund",
      refType: "order",
      refId: row.id,
      amountCents: 100,
    });
    await expect(
      lift(d, staffJwt, row.id, { approvalIds: [refundApproval.approvalId] }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    // A good approval next to the lifter's own: refused, and the good one is not spent.
    const good = await approvalBy(d, liftOf(row.id));
    await expect(
      lift(d, staffJwt, row.id, { approvalIds: [good.approvalId, own.approvalId] }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect(row.liftedAt).toBeUndefined();
    await expect(lift(d, staffJwt, row.id, { approvalIds: [good.approvalId] })).resolves.toEqual({
      ok: true,
    });
  });

  it("a refused lift spends no approval", async () => {
    const { d, staffJwt } = await world();
    const row = add(d, "frozen", { until: undefined });
    const { approvalId } = await approvalBy(d, liftOf(row.id));
    await expect(
      lift(d, staffJwt, row.id, {
        approvalIds: [approvalId],
        identityCheck: { passed: false, checks: ["card last 4"] },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(d.pinStore.staffApprovals[0]?.redeemedAt).toBeUndefined();
    await expect(lift(d, staffJwt, row.id, { approvalIds: [approvalId] })).resolves.toEqual({
      ok: true,
    });
  });

  it("an approval from someone no longer approving, or past its 24 hours, does not count", async () => {
    const { d, staffJwt } = await world();
    const row = add(d, "frozen", { until: undefined });
    const gone = await approvalBy(d, liftOf(row.id));
    const record = d.store.staff.find((r) => r.authUserId === gone.staffId);
    if (record === undefined) throw new Error("no record");
    record.role = "ops";
    await expect(
      lift(d, staffJwt, row.id, { approvalIds: [gone.approvalId] }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const stale = await approvalBy(d, liftOf(row.id));
    d.clock.advance(24 * HOUR);
    const fresh = await signEs256(
      d.key,
      claimsFor(d.store.staff[0]?.authUserId ?? "", {
        iat: Math.floor(d.clock.now() / 1000) - 60,
        exp: Math.floor(d.clock.now() / 1000) + 3000,
        amr: [{ method: "totp", timestamp: Math.floor(d.clock.now() / 1000) - 60 }],
      }),
    );
    await expect(lift(d, fresh, row.id, { approvalIds: [stale.approvalId] })).rejects.toMatchObject(
      { code: "APPROVAL_INVALID" },
    );
    expect(row.liftedAt).toBeUndefined();
  });

  it("needs a 2FA within the last 10 minutes (D-088 item 4)", async () => {
    const { d, staffId } = await world();
    const row = add(d, "inactive_reset");
    const stale = await signEs256(
      d.key,
      claimsFor(staffId, { amr: [{ method: "totp", timestamp: Math.floor(NOW / 1000) - 601 }] }),
    );
    await expect(lift(d, stale, row.id)).rejects.toMatchObject({ code: "TWO_FACTOR_REQUIRED" });
    expect(row.liftedAt).toBeUndefined();
    const fresh = await signEs256(
      d.key,
      claimsFor(staffId, { amr: [{ method: "totp", timestamp: Math.floor(NOW / 1000) - 600 }] }),
    );
    await expect(lift(d, fresh, row.id)).resolves.toEqual({ ok: true });
  });

  it('a new "That wasn\'t me" on a frozen account voids the open lift approvals for its freeze (review fix 5)', async () => {
    const { d, staffJwt } = await world();
    const userId = withPin(d);
    const first = await notMeLink(d, userId);
    await createHandlers(d).freeze({ linkToken: first.token }, meta());
    const frozen = d.store.blocks.find((b) => b.subjectId === userId && b.kind === "frozen");
    if (frozen === undefined) throw new Error("no freeze");
    const stale = await approvalBy(d, liftOf(frozen.id));
    const second = await notMeLink(d, userId);
    await createHandlers(d).freeze({ linkToken: second.token }, meta());
    expect(d.pinStore.staffApprovals[0]?.voidedAt).toBeDefined();
    await expect(
      lift(d, staffJwt, frozen.id, { approvalIds: [stale.approvalId] }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const fresh = await approvalBy(d, liftOf(frozen.id));
    await expect(
      lift(d, staffJwt, frozen.id, { approvalIds: [fresh.approvalId] }),
    ).resolves.toEqual({ ok: true });
  });

  it("a SIM-change block is not lifted early until the identity check is one auth-security records (D-087)", async () => {
    const { d, staffJwt } = await world();
    const row = add(d, "sim_change", { until: new Date(NOW + 60 * HOUR) });
    expect(liftRule("sim_change")).toBe("identity_check_pending");
    // No approval can be minted for it (review fix 9), and the lift itself is refused.
    await expect(approvalBy(d, liftOf(row.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      lift(d, staffJwt, row.id, { approvalIds: ["A".repeat(22)] }),
    ).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
    await expect(lift(d, staffJwt, row.id)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
    expect(row.liftedAt).toBeUndefined();
    expect(d.pinStore.staffApprovals).toHaveLength(0);
  });

  it("refuses a failed identity check on a customer's block, not on a staff phone's", async () => {
    const { d, staffJwt } = await world();
    const row = add(d, "inactive_reset");
    await expect(
      lift(d, staffJwt, row.id, { identityCheck: { passed: false, checks: ["card last 4"] } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const phone = add(d, "step_up", { subjectType: "staff_phone", subjectId: "+14165550199" });
    await expect(
      lift(d, staffJwt, phone.id, { identityCheck: { passed: false, checks: ["portal"] } }),
    ).resolves.toEqual({ ok: true });
    expect(row.liftedAt).toBeUndefined();
  });

  it("refuses ops, a bad session, an unknown, ended or lifted block, and a blank reason", async () => {
    const ops = await world("ops");
    const row = add(ops.d, "inactive_reset");
    await expect(lift(ops.d, ops.staffJwt, row.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { d, staffJwt } = await world();
    const stranger = await signEs256(await newSigningKey(), claimsFor(crypto.randomUUID()));
    await expect(lift(d, stranger, uuidv7())).rejects.toMatchObject({ code: "SESSION_INVALID" });
    await expect(lift(d, staffJwt, uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
    const ended = add(d, "step_up", {
      subjectType: "staff_phone",
      subjectId: "+14165550199",
      until: new Date(NOW - 1),
    });
    await expect(lift(d, staffJwt, ended.id)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
    const lifted = add(d, "inactive_reset", { liftedAt: new Date(NOW - 1) });
    await expect(lift(d, staffJwt, lifted.id)).rejects.toMatchObject({
      code: "BLOCK_NOT_LIFTABLE",
    });
    const open = add(d, "inactive_reset");
    await expect(lift(d, staffJwt, open.id, { reason: "   " })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(open.liftedAt).toBeUndefined();
  });

  it("the rules listBlocks shows are the ones enforced", () => {
    expect(liftRule("frozen")).toBe("two");
    expect(liftRule("inactive_reset")).toBe("one");
    expect(liftRule("post_reset_cap")).toBe("never");
  });

  it("a freeze's rule follows its cause: two for the owner's own and a chargeback's; a fraud freeze one only without open flags (D-059)", () => {
    expect(liftRule("frozen", "not_me")).toBe("two");
    expect(liftRule("frozen", "chargeback")).toBe("two");
    expect(liftRule("frozen", "fraud", false)).toBe("one");
    expect(liftRule("frozen", "fraud", true)).toBe("two");
    // The flags cannot be known yet (no chargeback.* consumer): unknown counts as open.
    expect(liftRule("frozen", "fraud")).toBe("two");
    expect(liftRule("frozen", undefined, false)).toBe("two");
  });
});

describe("review fixes (slice 3)", () => {
  const PHONE = "+14165550173";
  async function onboarding() {
    const d = await testDeps({ profile: { locale: "en", firstName: "Ama", phoneE164: PHONE } });
    d.pinStates = pinStateFromTable(d.pinStore);
    return d;
  }
  /** Records the transaction's calls in order, passing each through. */
  function recordCalls(d: TestDeps): string[] {
    const calls: string[] = [];
    const original = d.pinStore.transaction.bind(d.pinStore);
    d.pinStore.transaction = (work, access) =>
      original(
        (tx) =>
          work(
            new Proxy(tx, {
              get(target, name, receiver) {
                const value: unknown = Reflect.get(target, name, receiver);
                if (typeof value !== "function") return value;
                return (...args: unknown[]) => {
                  calls.push(
                    `${String(name)}${name === "lockSubject" ? `:${String(args[0])}` : ""}`,
                  );
                  return (value as (...a: unknown[]) => unknown).apply(target, args);
                };
              },
            }),
          ),
        access,
      );
    return calls;
  }

  it("HIGH: a freeze during onboarding cannot be undone by whoever reads the texts", async () => {
    const d = await onboarding();
    const h = createHandlers(d);
    const userId = uuidv7();
    const setup = await addLink(d.store, {
      userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    const privacy = await addLink(d.store, {
      userId,
      purpose: "privacy",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    const clients = await addLink(d.store, {
      userId,
      purpose: "clients",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    // The owner says "That wasn't me".
    await h.freeze({ linkToken: (await notMeLink(d, userId)).token }, meta());
    // The setup, privacy and clients links are voided with the PIN and payment links.
    expect(setup.link.usedAt).toBeDefined();
    expect(privacy.link.usedAt).toBeDefined();
    expect(clients.link.usedAt).toBeDefined();
    // Whoever read the setup link cannot set a PIN with it ...
    await expect(
      h.setPin({ token: setup.token, pin: "590417", pinConfirm: "590417" }, meta()),
    ).rejects.toMatchObject({ code: "LINK_USED" });
    // ... nor get a new setup link ...
    await expect(
      h.createSecureLink("agent-orchestrator")(
        { purpose: "setup", userId, idempotencyKey: "link:attack-0001" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    // ... nor use one that is somehow still live: no code, no PIN.
    const live = await addLink(d.store, {
      userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    await expect(
      h.startOtp(
        { purpose: "setup", token: live.token, idempotencyKey: "otp:attack-0001" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    await expect(
      h.setPin({ token: live.token, pin: "590417", pinConfirm: "590417" }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(d.pinStore.pins.has(userId)).toBe(false);
    expect(d.otpSender.sent).toHaveLength(0);
    // And a PIN set (or reset) after the freeze never unfreezes it.
    d.clock.advance(1000);
    d.pinStore.pins.set(userId, pinRow(userId, PIN, { setAt: new Date(d.clock.now()) }));
    await expect(
      h.unfreeze({ token: (await unfreezeLink(d, userId)).token, pin: PIN }, meta()),
    ).rejects.toMatchObject({
      code: "BLOCK_NOT_LIFTABLE",
    });
    d.pinStore.pins.set(userId, pinRow(userId, PIN, { resetAt: new Date(d.clock.now()) }));
    await expect(
      h.unfreeze({ token: (await unfreezeLink(d, userId)).token, pin: PIN }, meta()),
    ).rejects.toMatchObject({
      code: "BLOCK_NOT_LIFTABLE",
    });
    expect(d.hasher.verifies).toBe(0);
    expect(d.store.blocks.find((b) => b.kind === "frozen")?.liftedAt).toBeUndefined();
  });

  it("unfreeze: a SIM-change block running when the freeze was set counts, even after it ends (N1)", async () => {
    const d = await deps();
    const unfreeze = async (userId: string) =>
      createHandlers(d).unfreeze(
        { token: (await unfreezeLink(d, userId)).token, pin: PIN },
        meta(),
      );
    // Running at freeze time, never lifted by staff: it still counts once past its until.
    const held = withPin(d, { resetAt: new Date(NOW - 100 * HOUR) });
    d.store.blocks.push(
      block({
        kind: "sim_change",
        subjectId: held,
        setAt: new Date(NOW - 60 * HOUR),
        until: new Date(NOW + 12 * HOUR),
      }),
    );
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, held)).token }, meta());
    d.clock.advance(13 * HOUR);
    await expect(unfreeze(held)).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
    // Ended before the freeze, lifted by staff, or set before the last reset: none counts.
    const free = withPin(d, { resetAt: new Date(NOW - 100 * HOUR) });
    d.store.blocks.push(
      block({
        kind: "sim_change",
        subjectId: free,
        setAt: new Date(NOW - 90 * HOUR),
        until: new Date(NOW - 18 * HOUR),
      }),
      block({
        kind: "sim_change",
        subjectId: free,
        setAt: new Date(NOW - 101 * HOUR),
        until: new Date(NOW + 100 * HOUR),
        // Ended (not by staff: no lifted_by), so only the reset rule decides it.
        liftedAt: new Date(NOW - 99 * HOUR),
      }),
    );
    const lifted = block({
      kind: "sim_change",
      subjectId: free,
      setAt: new Date(NOW - 50 * HOUR),
      until: new Date(NOW + 50 * HOUR),
      liftedAt: new Date(NOW - 40 * HOUR),
    });
    d.store.blocks.push(lifted);
    d.pinStore.blockMeta.set(lifted.id, { liftedBy: uuidv7() });
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, free)).token }, meta());
    await expect(unfreeze(free)).resolves.toEqual({ ok: true });
  });

  it("while Frozen no new privacy or clients link, and no privacy code (N2)", async () => {
    const d = await onboarding();
    const userId = withPin(d);
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, userId)).token }, meta());
    for (const purpose of ["privacy", "clients"]) {
      await expect(
        createHandlers(d).createSecureLink("agent-orchestrator")(
          { purpose, userId, idempotencyKey: `link:n2-${purpose}-01` },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    }
    const live = await addLink(d.store, {
      userId,
      purpose: "privacy",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    await expect(
      createHandlers(d).startOtp(
        { purpose: "privacy", token: live.token, idempotencyKey: "otp:n2-0001" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    expect(d.otpSender.sent).toHaveLength(0);
  });

  it("a create losing the key race writes nothing: an earlier resent not_me stays live (N4)", async () => {
    const d = await deps();
    const userId = uuidv7();
    const make = (user: string, idempotencyKey: string) =>
      createHandlers(d).createSecureLink("agent-orchestrator")(
        { purpose: "not_me", userId: user, idempotencyKey },
        meta(),
      );
    const earlier = await make(userId, "link:n4-earlier");
    await make(uuidv7(), "link:n4-race");
    const original = d.pinStore.transaction.bind(d.pinStore);
    d.pinStore.transaction = (work, access) =>
      original((tx) => work({ ...tx, findIssuedLink: () => Promise.resolve(undefined) }), access);
    await expect(make(userId, "link:n4-race")).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(d.store.links.find((row) => row.id === earlier.linkId)?.usedAt).toBeUndefined();
  });

  it("startOtp: a retry of a send that failed is UNAVAILABLE again, never the old challenge as if sent", async () => {
    const d = await onboarding();
    const { token } = await addLink(d.store, {
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    const input = { purpose: "setup", token, idempotencyKey: "otp:retry-0001" };
    d.otpSender.fail = true;
    await expect(createHandlers(d).startOtp(input, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    d.otpSender.fail = false;
    await expect(createHandlers(d).startOtp(input, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(d.otpSender.sent).toHaveLength(0);
  });

  it("freeze takes the user's link lock before it reads or writes anything", async () => {
    const d = await deps();
    const userId = withPin(d);
    const calls = recordCalls(d);
    await createHandlers(d).freeze({ linkToken: (await notMeLink(d, userId)).token }, meta());
    expect(calls[0]).toBe(`lockSubject:authsec.links:${userId}`);
  });

  it("a create racing another on the same key (two users) is IDEMPOTENCY_KEY_REUSED, not UNAVAILABLE", async () => {
    const d = await deps();
    const make = (userId: string) =>
      createHandlers(d).createSecureLink("agent-orchestrator")(
        { purpose: "clients", userId, idempotencyKey: "link:race-0001" },
        meta(),
      );
    await make(uuidv7());
    // The second create read before the first committed: it finds no earlier link.
    const original = d.pinStore.transaction.bind(d.pinStore);
    d.pinStore.transaction = (work, access) =>
      original((tx) => work({ ...tx, findIssuedLink: () => Promise.resolve(undefined) }), access);
    await expect(make(uuidv7())).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
});
