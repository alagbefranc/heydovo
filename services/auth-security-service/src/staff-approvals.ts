import { authSecurityMethods } from "@heydovo/contracts";
import type { Settings, StaffRole } from "@heydovo/contracts";
import type { z } from "zod";

import { liftRule } from "./lift-rules";
import { sha256Hex } from "./links";
import type { PinStore, PinTx, StaffApprovalBound, StaffApprovalRow } from "./pin-store";
import { newApprovalId } from "./pins";
import { invariant, refuse } from "./refuse";
import { verifyStaffSession } from "./sessions";
import type { SessionDeps } from "./sessions";

/**
 * Staff approvals (docs/ALGORITHMS.md §20; D-026; docs/AUTH.md §4 and §7).
 * services/auth-security-service/CLAUDE.md, "Built (step 6, slice 4)".
 *
 * `approveStaffAction` (the admin portal, through api-gateway; the staff session is the proof and
 * reaches no other service): the session is checked as `verifyStaffSession` checks it, the role
 * must be owner, finance or support, and its newest 2FA must be within 10 minutes (the gateway
 * checks the same, `freshTwoFactor`; this service does not rely on it). The approval is bound to
 * the staff member, the action, the ref and the amount; its id (128 random bits, base64url) is
 * returned once and only its SHA-256 is stored; it lives 24 hours (§20) and is used once. Each
 * action names its own kind of ref (reading of the contract's note: a refund an order or booking,
 * with an amount; a lift a block, with none; a wallet closing a user; chargeback evidence a
 * chargeback). A lift approval names an active block whose lift needs a second staff member (a
 * one-person block, a SIM-change block before the recorded identity check, and a block nobody
 * lifts are FORBIDDEN: liftBlock would never use the approval). A repeat with the same key by the
 * same staff member is refused as already approved (IDEMPOTENCY_KEY_REUSED) and changes nothing:
 * the first id stays valid and is never returned again (D-088 item 3).
 *
 * `redeemStaffApprovals` (the wallet's, WalletApi): yes only if every id is live, unredeemed,
 * bound to exactly this, from different staff members who still hold an approving role, and
 * enough of them: a refund above `refundTwoPersonThresholdCents`, a wallet closing and chargeback
 * evidence need two, at least one finance or owner (D-088 items 1 and 2); a refund at or below the
 * threshold needs two (any approving roles) when the one approver's refunds approved alone in the
 * last 24 hours plus this one would pass `refundStaffDailyCapCents` (D-026; reaching it exactly is
 * allowed [CONFIRM]). Short of that: STAFF_APPROVAL_REQUIRED. A lift approval is never redeemed
 * here: only `liftBlock` uses it. All the ids are redeemed together or none is, locked in id order
 * so overlapping redemptions cannot deadlock. The key is bound to its ids: the same key with other
 * ids is IDEMPOTENCY_KEY_REUSED; with the same ids it gets the same answer, even after expiry,
 * while the approvers still hold an approving role.
 *
 * `redeemForLift` (inside `liftBlock`'s transaction): the second staff member's approval for a
 * lift, never the lifter's own.
 */

/** §20: a staff approval is valid for 24 hours and single use. */
export const STAFF_APPROVAL_HOURS = 24;
/** AUTH.md §4 and §7: approvals need a 2FA within the last 10 minutes. */
export const FRESH_TWO_FACTOR_MS = 10 * 60_000;
/** The gateway's skew for a 2FA time a little ahead of this clock. */
const TWO_FACTOR_SKEW_MS = 30_000;
/** D-026: what each staff member approved alone is counted over the last 24 hours. */
export const SOLO_WINDOW_HOURS = 24;

const APPROVING_ROLES: ReadonlySet<StaffRole> = new Set<StaffRole>(["owner", "finance", "support"]);
/** D-088 items 1 and 2: a two-person approval needs one of these among its approvers. */
const SENIOR_ROLES: ReadonlySet<StaffRole> = new Set<StaffRole>(["owner", "finance"]);

/** Which kind of ref each action is bound to, and whether it carries an amount. */
const REF_OF_ACTION: Record<
  StaffApprovalBound["action"],
  { refTypes: readonly StaffApprovalBound["refType"][]; amount: "required" | "never" | "optional" }
> = {
  refund: { refTypes: ["order", "booking"], amount: "required" },
  lift_block: { refTypes: ["block"], amount: "never" },
  close_wallet: { refTypes: ["user"], amount: "optional" },
  chargeback_evidence: { refTypes: ["chargeback"], amount: "optional" },
};

export type StaffApprovalSettings = Pick<
  Settings,
  "refundTwoPersonThresholdCents" | "refundStaffDailyCapCents"
>;

export interface StaffApprovalDeps extends SessionDeps {
  pinStore: PinStore;
  staffApprovalSettings: StaffApprovalSettings;
}

type Refusal = Parameters<typeof refuse>[0];
const ApproveInput = authSecurityMethods.approveStaffAction.input;
const RedeemInput = authSecurityMethods.redeemStaffApprovals.input;
type ApproveOutput = z.output<typeof authSecurityMethods.approveStaffAction.output>;
type RedeemOutput = z.output<typeof authSecurityMethods.redeemStaffApprovals.output>;

function boundOf(input: {
  action: StaffApprovalBound["action"];
  refType: StaffApprovalBound["refType"];
  refId: string;
  amountCents?: number | undefined;
}): StaffApprovalBound | undefined {
  const rule = REF_OF_ACTION[input.action];
  if (!rule.refTypes.includes(input.refType)) return undefined;
  if (rule.amount === "required" && input.amountCents === undefined) return undefined;
  if (rule.amount === "never" && input.amountCents !== undefined) return undefined;
  return {
    action: input.action,
    refType: input.refType,
    refId: input.refId.toLowerCase(),
    amountCents: input.amountCents,
  };
}

const sameBound = (row: StaffApprovalBound, bound: StaffApprovalBound): boolean =>
  row.action === bound.action &&
  row.refType === bound.refType &&
  row.refId === bound.refId &&
  row.amountCents === bound.amountCents;

export function freshTwoFactor(twoFactorAt: string, now: number): boolean {
  const at = Date.parse(twoFactorAt);
  if (Number.isNaN(at)) return false;
  return at <= now + TWO_FACTOR_SKEW_MS && now - at <= FRESH_TWO_FACTOR_MS;
}

function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return parsed.data;
}

// approveStaffAction ------------------------------------------------------------------------------

export async function approveStaffAction(
  deps: StaffApprovalDeps,
  input: unknown,
  correlationId: string,
): Promise<ApproveOutput> {
  const parsed = ApproveInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const bound = boundOf(parsed.data);
  if (bound === undefined) throw refuse("VALIDATION_FAILED");
  const staff = await verifyStaffSession(deps, { jwt: parsed.data.staffJwt }, correlationId);
  if (!APPROVING_ROLES.has(staff.role)) throw refuse("FORBIDDEN");
  if (!freshTwoFactor(staff.twoFactorAt, deps.now())) throw refuse("TWO_FACTOR_REQUIRED");
  const staffId = staff.staffId.toLowerCase();
  const key = parsed.data.idempotencyKey;
  const id = newApprovalId();
  const approvalHash = await sha256Hex(id);

  const outcome = await deps.pinStore.transaction(
    async (tx): Promise<Refusal | { expiresAt: Date }> => {
      if (bound.action === "lift_block") {
        const block = await tx.blockForUpdate(bound.refId);
        const active =
          block !== undefined &&
          block.liftedAt === undefined &&
          (block.until === undefined || block.until.getTime() > deps.now());
        if (block === undefined || !active) return "NOT_FOUND";
        // Only a lift that needs a second staff member can use an approval (review fix 9).
        if (liftRule(block.kind, block.cause, undefined) !== "two") return "FORBIDDEN";
      }
      // Already approved under this key: refused, and the first id stays valid (D-088 item 3).
      if ((await tx.staffApprovalByKey(staffId, key)) !== undefined)
        return "IDEMPOTENCY_KEY_REUSED";
      const inserted = await tx.insertStaffApproval({
        id: crypto.randomUUID(),
        approvalHash,
        staffId,
        ...bound,
        idempotencyKey: key,
        validHours: STAFF_APPROVAL_HOURS,
      });
      // The key taken by a concurrent request: throw, so nothing of this one is kept.
      if (inserted === undefined) throw refuse("IDEMPOTENCY_KEY_REUSED");
      return inserted;
    },
  );
  if (typeof outcome === "string") throw refuse(outcome);
  return checked(authSecurityMethods.approveStaffAction.output, {
    approvalId: id,
    expiresAt: outcome.expiresAt.toISOString(),
  });
}

// Redemption, shared by the wallet's method and liftBlock ------------------------------------------

/**
 * Reads and checks the approvals for one redemption, in the caller's transaction: every id known,
 * distinct, bound to exactly `bound`, from distinct staff members who still hold an approving role.
 * Returns the rows in the order of `ids`, or a refusal.
 */
async function approvalsFor(
  tx: PinTx,
  ids: readonly string[],
  bound: StaffApprovalBound,
  key: string,
): Promise<StaffApprovalRow[] | "APPROVAL_INVALID" | "IDEMPOTENCY_KEY_REUSED"> {
  if (new Set(ids).size !== ids.length) return "APPROVAL_INVALID";
  const hashes = await Promise.all(ids.map((id) => sha256Hex(id)));
  // The key is bound to its ids (review fix 7): one already used for other ids is refused.
  const used = await tx.staffApprovalHashesByRedeemKey(key, bound.action === "lift_block");
  const sameIds = used.length === hashes.length && hashes.every((hash) => used.includes(hash));
  if (used.length > 0 && !sameIds) return "IDEMPOTENCY_KEY_REUSED";
  const found = await tx.staffApprovalsForUpdate(hashes);
  const rows = hashes.map((hash) => found.find((row) => row.approvalHash === hash));
  const ok = rows.every(
    (row) =>
      row !== undefined &&
      row.voidedAt === undefined &&
      sameBound(row, bound) &&
      row.approverRole !== undefined &&
      APPROVING_ROLES.has(row.approverRole),
  );
  if (!ok) return "APPROVAL_INVALID";
  const present = rows as StaffApprovalRow[];
  if (new Set(present.map((row) => row.staffId)).size !== present.length) return "APPROVAL_INVALID";
  return present;
}

/** A retry: every row redeemed together, under this key. Undefined when none was redeemed. */
function retryAnswer(rows: readonly StaffApprovalRow[], key: string): boolean | undefined {
  if (rows.every((row) => row.redeemedAt === undefined)) return undefined;
  return rows.every((row) => row.redeemKey === key && row.redeemedWith === rows.length);
}

/** Redeems every row together, or throws so the transaction keeps nothing. */
async function redeemAll(
  tx: PinTx,
  rows: readonly StaffApprovalRow[],
  key: string,
  now: number,
): Promise<void> {
  if (rows.some((row) => row.expiresAt.getTime() <= now)) throw refuse("APPROVAL_INVALID");
  const redeemed = await tx.redeemStaffApprovals(
    rows.map((row) => row.id),
    key,
    rows.length,
  );
  if (redeemed !== rows.length) throw refuse("APPROVAL_INVALID");
}

// redeemStaffApprovals ----------------------------------------------------------------------------

export async function redeemStaffApprovals(
  deps: Pick<StaffApprovalDeps, "pinStore" | "staffApprovalSettings" | "now">,
  input: unknown,
): Promise<RedeemOutput> {
  const parsed = RedeemInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const bound = boundOf(parsed.data.bound);
  // A lift approval is liftBlock's alone; a refund always names its amount.
  if (bound === undefined || bound.action === "lift_block") throw refuse("APPROVAL_INVALID");
  const { approvalIds, idempotencyKey: key } = parsed.data;
  const settings = deps.staffApprovalSettings;

  const staffIds = await deps.pinStore.transaction(async (tx): Promise<string[]> => {
    const rows = await approvalsFor(tx, approvalIds, bound, key);
    if (typeof rows === "string") throw refuse(rows);
    const retry = retryAnswer(rows, key);
    if (retry === false) throw refuse("APPROVAL_INVALID");
    const ids = rows.map((row) => row.staffId);
    if (retry === true) return ids;

    const amount = bound.amountCents ?? 0;
    const twoWithSenior =
      bound.action !== "refund" || amount > settings.refundTwoPersonThresholdCents;
    if (twoWithSenior) {
      // D-088 items 1 and 2: two different approvers, at least one finance or owner.
      const senior = rows.some(
        (row) => row.approverRole !== undefined && SENIOR_ROLES.has(row.approverRole),
      );
      if (rows.length < 2 || !senior) throw refuse("STAFF_APPROVAL_REQUIRED");
    } else {
      const [only] = rows;
      if (rows.length === 1 && only !== undefined) {
        // One approver's refunds approved alone take turns, so two cannot both fit under the cap.
        await tx.lockSubject(`authsec.staff_solo:${only.staffId}`);
        const solo = await tx.staffSoloRefundsSince(only.staffId, SOLO_WINDOW_HOURS);
        if (solo + amount > settings.refundStaffDailyCapCents) {
          throw refuse("STAFF_APPROVAL_REQUIRED");
        }
      }
    }
    await redeemAll(tx, rows, key, deps.now());
    return ids;
  });
  return checked(authSecurityMethods.redeemStaffApprovals.output, { approved: true, staffIds });
}

// liftBlock's second approval ---------------------------------------------------------------------

/**
 * The second staff member's approval for a lift (§18, §20), redeemed in the lift's own transaction
 * so a refused lift redeems nothing: every id a live `lift_block` approval of this block, from
 * staff members other than the lifter (a staff member never approves their own lift), redeemed
 * with the lift's key. Throws APPROVAL_INVALID (rolling the transaction back) otherwise.
 */
export async function redeemForLift(
  tx: PinTx,
  now: number,
  request: {
    approvalIds: readonly string[];
    blockId: string;
    lifterStaffId: string;
    idempotencyKey: string;
  },
): Promise<string[]> {
  const bound: StaffApprovalBound = {
    action: "lift_block",
    refType: "block",
    refId: request.blockId,
    amountCents: undefined,
  };
  const rows = await approvalsFor(tx, request.approvalIds, bound, request.idempotencyKey);
  if (typeof rows === "string") throw refuse(rows);
  if (rows.some((row) => row.staffId === request.lifterStaffId)) throw refuse("APPROVAL_INVALID");
  if (retryAnswer(rows, request.idempotencyKey) !== undefined) throw refuse("APPROVAL_INVALID");
  await redeemAll(tx, rows, request.idempotencyKey, now);
  return rows.map((row) => row.staffId);
}
