import {
  authSecurityEvents,
  authSecurityMethods,
  EVENTS,
  LinkToken,
  VENDOR_ACTION_LINKS_BY_CALLER,
} from "@heydovo/contracts";
import type { EventDef, ServiceName } from "@heydovo/contracts";
import { buildEnvelope, parseEvent } from "@heydovo/sdk";
import type { z } from "zod";

import { sha256Hex } from "./links";
import { uuidv7 } from "./lib/ids";
import { newApprovalId } from "./pins";
import { invariant, refuse } from "./refuse";
import { newLinkToken } from "./secure-links";
import type {
  ActionRecordIssuer,
  CommandSignal,
  VendorActionStore,
  VendorLinkIssuer,
  VendorTx,
} from "./vendor-store";

/**
 * Vendor actions (docs/ALGORITHMS.md §8, §14, §17, §18; D-074, D-075, D-081 A1, A2, C7, C10, C11;
 * D-082 3.9). services/auth-security-service/CLAUDE.md, "Built (step 6, slice 5)".
 *
 * The one-tap vendor action link (`vendor_action`): ready on a delivery order (it books a courier)
 * and pausing a store (it stops the store) are confirmed by one button on our page, never by a
 * word. `createVendorActionLink` binds a link to the staff member and phone, the order (ready) or
 * the location (pause) and the one action; order-booking asks for ready, vendor-service for pause
 * (D-081 C10). A fresh link for the same phone, action and target voids the earlier one (§17's
 * re-prompt). Opening the page (`resolveLink`) does nothing; the page's one POST, behind Turnstile
 * at api-gateway, is `useVendorActionLink`: the link is used once, here, and the gateway gets the
 * vendor actor (today's role and locations from `vendor_staff_index`, the status from the cache,
 * never the link) with `via: "link"`, to call order-booking `markReady` or vendor-service
 * `pauseLocation` itself.
 *
 * Action records (`issueActionCode` / `verifyActionCode`, the codes gone, D-081 A2): one per
 * recipient phone, its button token returned once and only its SHA-256 kept; one tap answers any
 * invited action, once (first action wins).
 *
 * The step-up hour (`recordCommandSignal`, `getCommandPolicy`; §14, §17, D-074 item 4): three
 * plain declines in a row (no accept between them, D-090) within 30 minutes, or five commands for refs that are not pending within an
 * hour, from one number start one hour during which every vendor action from that number (texts,
 * button taps, one-tap links) is refused and the portal keeps working. It is a `step_up` block on
 * the staff phone (§18's one place), alerted with `security.block_set`; starting it voids the
 * links and button tokens issued to that number before it (D-081 C11, D-082 3.9). Staff may end it
 * early with `liftBlock` (one staff member, src/lift-rules.ts).
 *
 * Voiding (§17): `voidOnEvent` is the pure handler the queue consumers will call: an `order.*` or
 * `booking.*` event voids that ref's open links and records issued at or before it; any staff
 * change for a member (`vendor.updated`) voids their links and records.
 *
 * The cap: at most `LINKS_PER_TARGET_PER_HOUR` links per phone, action and target an hour; the
 * next is RATE_LIMITED and the live link is kept. Signals sent during an hour are not stored, and
 * counting for the next hour starts at the previous hour's end. `removeOldCommandSignals` is the
 * retention function for the signals.
 */

/** §8: a pause link is short-lived, as the pause code was. */
export const PAUSE_LINK_MINUTES = 10;
/**
 * A ready link lives "until the order moves on" (voided by the order's events, §17); this is only
 * a ceiling so a link whose event never comes does not live forever [CONFIRM owner].
 */
export const READY_LINK_HOURS = 12;
/** The same ceiling for an action record's button token [CONFIRM owner]. */
export const ACTION_RECORD_HOURS = 12;
/** §14, §17: the step-up hour and its thresholds (auth-security config; no setting holds them). */
export const STEP_UP_MINUTES = 60;
export const DECLINES_TO_STEP_UP = 3;
export const DECLINE_WINDOW_MINUTES = 30;
export const UNKNOWN_REFS_TO_STEP_UP = 5;
export const UNKNOWN_REF_WINDOW_MINUTES = 60;
/** At most this many links per phone, action and target (order, or location for a pause) an hour. */
export const LINKS_PER_TARGET_PER_HOUR = 3;
/**
 * Retention of `command_signals`: the longest window that counts them. 0011's delete policy holds
 * the same 60 minutes, so the database refuses to remove anything younger.
 */
export const SIGNAL_RETENTION_MINUTES = Math.max(
  DECLINE_WINDOW_MINUTES,
  UNKNOWN_REF_WINDOW_MINUTES,
);
export const SIGNAL_RETENTION_BATCH = 1000;
export const SIGNAL_RETENTION_MAX_BATCHES = 20;

const THRESHOLDS: Record<Exclude<CommandSignal, "accept">, { count: number; minutes: number }> = {
  plain_decline: { count: DECLINES_TO_STEP_UP, minutes: DECLINE_WINDOW_MINUTES },
  unknown_ref: { count: UNKNOWN_REFS_TO_STEP_UP, minutes: UNKNOWN_REF_WINDOW_MINUTES },
};
const PAUSE_ROLES: ReadonlySet<string> = new Set(["owner", "manager"]);

export interface VendorActionDeps {
  vendorActions: VendorActionStore;
  /** SECURE_LINK_BASE_URL; undefined when not configured (UNAVAILABLE). */
  linkBaseUrl: string | undefined;
  now: () => number;
}

type Refusal = Parameters<typeof refuse>[0];
const methods = authSecurityMethods;
type CreateOutput = z.output<typeof methods.createVendorActionLink.output>;
type UseOutput = z.output<typeof methods.useVendorActionLink.output>;
type IssueOutput = z.output<typeof methods.issueActionCode.output>;
type VerifyOutput = z.output<typeof methods.verifyActionCode.output>;
type PolicyOutput = z.output<typeof methods.getCommandPolicy.output>;

function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return parsed.data;
}

const phoneLock = (phone: string) => `authsec.phone:${phone}`;

/** A step-up hour or a frozen staff phone: every vendor action from that number is refused. */
async function phoneBlocked(tx: VendorTx, phone: string): Promise<boolean> {
  return (await tx.activePhoneBlocks(phone)).length > 0;
}

// createVendorActionLink ---------------------------------------------------------------------------

export async function createVendorActionLink(
  deps: VendorActionDeps,
  input: unknown,
  caller: ServiceName,
): Promise<CreateOutput> {
  const parsed = methods.createVendorActionLink.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const link = parsed.data;
  if (!(VENDOR_ACTION_LINKS_BY_CALLER[caller] ?? []).includes(link.action)) {
    throw refuse("FORBIDDEN");
  }
  const base = deps.linkBaseUrl;
  if (base === undefined) throw invariant("UNAVAILABLE", "no secure link base URL configured");
  const issuedBy = caller as VendorLinkIssuer;
  const bound = {
    action: link.action,
    staffId: link.staffId.toLowerCase(),
    vendorId: link.vendorId.toLowerCase(),
    locationId: link.locationId.toLowerCase(),
    phoneE164: link.phoneE164,
    orderId: link.orderId?.toLowerCase(),
    // Display only, for the page (D-090); never read for authority.
    orderRef: link.orderRef,
    storeName: link.storeName,
    locale: link.locale,
  };
  const token = newLinkToken();
  const tokenHash = await sha256Hex(token);
  const minutes = link.action === "pause" ? PAUSE_LINK_MINUTES : READY_LINK_HOURS * 60;

  const outcome = await deps.vendorActions.transaction(
    async (tx): Promise<Refusal | { linkId: string; expiresAt: Date }> => {
      // The lock a step-up hour's start takes: no link made meanwhile outlives it.
      await tx.lockSubject(phoneLock(bound.phoneE164));
      const earlier = await tx.vendorLinkByKey(issuedBy, link.idempotencyKey);
      if (earlier !== undefined) {
        const same =
          earlier.action === bound.action &&
          earlier.staffId === bound.staffId &&
          earlier.vendorId === bound.vendorId &&
          earlier.locationId === bound.locationId &&
          earlier.phoneE164 === bound.phoneE164 &&
          earlier.orderId === bound.orderId &&
          earlier.orderRef === bound.orderRef &&
          earlier.storeName === bound.storeName &&
          earlier.locale === bound.locale;
        const rekeyed = same ? await tx.rekeyVendorLink(earlier.id, tokenHash) : undefined;
        if (rekeyed === undefined) return "IDEMPOTENCY_KEY_REUSED";
        return { linkId: earlier.id, expiresAt: rekeyed.expiresAt };
      }
      if (await phoneBlocked(tx, bound.phoneE164)) return "BLOCKED";
      const staff = await tx.vendorStaff(bound.vendorId, bound.staffId);
      if (!staff?.locationIds.includes(bound.locationId)) return "FORBIDDEN";
      if (bound.action === "pause" && !PAUSE_ROLES.has(staff.role)) return "FORBIDDEN";
      // The cap: refused before anything is voided, so the live link keeps working.
      const recent = await tx.countRecentVendorLinks(
        bound.phoneE164,
        bound.action,
        bound.orderId,
        bound.locationId,
        60,
      );
      if (recent >= LINKS_PER_TARGET_PER_HOUR) return "RATE_LIMITED";

      await tx.voidVendorLinksFor(bound.phoneE164, bound.action, bound.orderId, bound.locationId);
      const id = uuidv7(deps.now());
      const inserted = await tx.insertVendorLink({
        id,
        tokenHash,
        ...bound,
        issuedBy,
        idempotencyKey: link.idempotencyKey,
        validMinutes: minutes,
      });
      // The key taken meanwhile by another phone's create: thrown, so the voiding rolls back.
      if (inserted === undefined) throw refuse("IDEMPOTENCY_KEY_REUSED");
      return { linkId: id, expiresAt: inserted.expiresAt };
    },
  );
  if (typeof outcome === "string") throw refuse(outcome);
  return checked(methods.createVendorActionLink.output, {
    linkId: outcome.linkId,
    url: `${base}${token}`,
    expiresAt: outcome.expiresAt.toISOString(),
  });
}

// useVendorActionLink ------------------------------------------------------------------------------

export async function useVendorActionLink(
  deps: VendorActionDeps,
  input: unknown,
): Promise<UseOutput> {
  const parsed = methods.useVendorActionLink.input.safeParse(input);
  if (!parsed.success || !LinkToken.safeParse(parsed.data.token).success) {
    throw refuse("LINK_INVALID");
  }
  const tokenHash = await sha256Hex(parsed.data.token);
  const outcome = await deps.vendorActions.transaction(async (tx): Promise<Refusal | UseOutput> => {
    const link = await tx.vendorLinkByHashForUpdate(tokenHash);
    if (link === undefined) return "LINK_INVALID";
    if (link.usedAt !== undefined) return "LINK_USED";
    if (link.expiresAt.getTime() <= deps.now()) return "LINK_EXPIRED";
    if (await phoneBlocked(tx, link.phoneE164)) return "BLOCKED";
    const staff = await tx.vendorStaff(link.vendorId, link.staffId);
    if (!staff?.locationIds.includes(link.locationId)) return "FORBIDDEN";
    if (link.action === "pause" && !PAUSE_ROLES.has(staff.role)) return "FORBIDDEN";
    const status = await tx.vendorStatus(link.vendorId);
    if (status === undefined) throw invariant("UNAVAILABLE", "vendor status not in the cache");
    if (status !== "approved") return "VENDOR_NOT_APPROVED";
    if (!(await tx.useVendorLink(link.id))) return "LINK_USED";
    return {
      action: link.action,
      actor: {
        kind: "vendor",
        id: link.staffId,
        vendorId: link.vendorId,
        role: staff.role,
        locationIds: staff.locationIds,
        vendorStatus: status,
        via: "link",
      },
      locationId: link.locationId,
      ...(link.orderId === undefined ? {} : { refType: "order" as const, refId: link.orderId }),
    };
  });
  if (typeof outcome === "string") throw refuse(outcome);
  return checked(methods.useVendorActionLink.output, outcome);
}

// issueActionCode / verifyActionCode ---------------------------------------------------------------

export async function issueActionCode(
  deps: VendorActionDeps,
  input: unknown,
  caller: ServiceName,
): Promise<IssueOutput> {
  const parsed = methods.issueActionCode.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const record = parsed.data;
  if ((record.refType === undefined) !== (record.refId === undefined)) {
    throw refuse("VALIDATION_FAILED");
  }
  if (!(methods.issueActionCode.callers as readonly string[]).includes(caller)) {
    throw refuse("FORBIDDEN");
  }
  const issuedBy = caller as ActionRecordIssuer;
  const actions = [...new Set(record.actions)].sort();
  const refId = record.refId?.toLowerCase();
  const staffId = record.staffId.toLowerCase();
  const buttonToken = newApprovalId();
  const hash = await sha256Hex(buttonToken);

  const outcome = await deps.vendorActions.transaction(
    async (tx): Promise<Refusal | { expiresAt: Date }> => {
      await tx.lockSubject(phoneLock(record.phoneE164));
      const earlier = await tx.actionRecordByKey(issuedBy, record.idempotencyKey);
      if (earlier !== undefined) {
        const same =
          earlier.phoneE164 === record.phoneE164 &&
          earlier.staffId === staffId &&
          earlier.refType === record.refType &&
          earlier.refId === refId &&
          [...earlier.actions].sort().join() === actions.join();
        const rekeyed = same ? await tx.rekeyActionRecord(earlier.id, hash) : undefined;
        return rekeyed ?? "IDEMPOTENCY_KEY_REUSED";
      }
      // A frozen staff phone takes no new buttons. A step-up hour does not stop the alert: its
      // taps are refused until the hour ends (verifyActionCode), and tokens issued before the hour
      // were voided when it started.
      const blocks = await tx.activePhoneBlocks(record.phoneE164);
      if (blocks.some((b) => b.kind === "staff_phone_frozen")) return "BLOCKED";
      const inserted = await tx.insertActionRecord({
        id: uuidv7(deps.now()),
        buttonTokenHash: hash,
        phoneE164: record.phoneE164,
        staffId,
        actions,
        refType: record.refType,
        refId,
        issuedBy,
        idempotencyKey: record.idempotencyKey,
        validMinutes: ACTION_RECORD_HOURS * 60,
      });
      if (inserted === undefined) throw refuse("IDEMPOTENCY_KEY_REUSED");
      return inserted;
    },
  );
  if (typeof outcome === "string") throw refuse(outcome);
  return checked(methods.issueActionCode.output, {
    buttonToken,
    expiresAt: outcome.expiresAt.toISOString(),
  });
}

export async function verifyActionCode(
  deps: VendorActionDeps,
  input: unknown,
): Promise<VerifyOutput> {
  const parsed = methods.verifyActionCode.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const tap = parsed.data;
  const hash = await sha256Hex(tap.buttonToken);
  const outcome = await deps.vendorActions.transaction(
    async (tx): Promise<Refusal | VerifyOutput> => {
      await tx.lockSubject(phoneLock(tap.phoneE164));
      if (await phoneBlocked(tx, tap.phoneE164)) return "BLOCKED";
      const record = await tx.actionRecordByHashForUpdate(hash);
      if (
        record?.phoneE164 !== tap.phoneE164 ||
        record.usedAt !== undefined ||
        record.expiresAt.getTime() <= deps.now() ||
        !record.actions.includes(tap.action)
      ) {
        return "CODE_INCORRECT";
      }
      if (!(await tx.useActionRecord(record.id))) return "CODE_INCORRECT";
      return {
        action: tap.action,
        ...(record.refType === undefined ? {} : { refType: record.refType }),
        ...(record.refId === undefined ? {} : { refId: record.refId }),
      };
    },
  );
  if (typeof outcome === "string") throw refuse(outcome);
  return checked(methods.verifyActionCode.output, outcome);
}

// The step-up hour ---------------------------------------------------------------------------------

export async function getCommandPolicy(
  deps: VendorActionDeps,
  input: unknown,
): Promise<PolicyOutput> {
  const parsed = methods.getCommandPolicy.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const blocks = await deps.vendorActions.transaction(
    (tx) => tx.activePhoneBlocks(parsed.data.phoneE164),
    "read",
  );
  const ends = blocks
    .filter((b) => b.kind === "step_up" && b.until !== undefined)
    .map((b) => b.until?.getTime() ?? 0);
  return checked(methods.getCommandPolicy.output, {
    ...(ends.length === 0 ? {} : { stepUpUntil: new Date(Math.max(...ends)).toISOString() }),
    frozen: blocks.some((b) => b.kind === "staff_phone_frozen"),
  });
}

export async function recordCommandSignal(
  deps: VendorActionDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true }> {
  const parsed = methods.recordCommandSignal.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { phoneE164, kind, idempotencyKey } = parsed.data;
  await deps.vendorActions.transaction(async (tx) => {
    await tx.lockSubject(phoneLock(phoneE164));
    // During an hour a signal is not stored: it can never count toward the next one.
    const blocks = await tx.activePhoneBlocks(phoneE164);
    if (blocks.some((b) => b.kind === "step_up")) return;
    // A retry of the same signal counts once.
    if (!(await tx.insertSignal(phoneE164, kind, idempotencyKey))) return;
    // An accept only ends the run of declines (D-090); it starts nothing.
    if (kind === "accept") return;
    const rule = THRESHOLDS[kind];
    if ((await tx.countSignals(phoneE164, kind, rule.minutes)) < rule.count) return;

    const hour = await tx.insertStepUp(phoneE164, STEP_UP_MINUTES);
    // D-081 C11, D-082 3.9: what was texted to that number before the hour never works again.
    await tx.voidPhoneActions(phoneE164);
    await tx.writeEvent(
      buildEnvelope(
        authSecurityEvents["security.block_set"],
        {
          data: {
            subjectType: "staff_phone",
            subjectId: phoneE164,
            kind: "step_up",
            until: hour.until.toISOString(),
          },
          actor: { kind: "system" },
          correlationId,
          idempotencyKey: `security.block_set:step_up:${hour.id}`,
        },
        deps.now,
      ),
    );
  });
  return { ok: true };
}

// Voiding on events (§17) --------------------------------------------------------------------------

const CONSUMER: ServiceName = "auth-security-service";

/**
 * The pure handler for the events that end a step: `order.*` and `booking.*` void the open links
 * and records of that ref issued at or before the event; `vendor.updated` voids the links and
 * records of every staff member it lists (any change for them). An event this service does not consume changes nothing;
 * one that breaks its contract is VALIDATION_FAILED (the consumer dead-letters it). Voiding again is
 * a no-op, so a redelivery is harmless.
 */
export async function voidOnEvent(
  deps: VendorActionDeps,
  body: unknown,
): Promise<{ links: number; records: number }> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  // Own keys only: a type such as "constructor" or "toString" is not an event, and is ignored.
  const def =
    typeof type === "string" && Object.hasOwn(EVENTS, type)
      ? EVENTS[type as keyof typeof EVENTS]
      : undefined;
  const consumed =
    def !== undefined &&
    (def.consumers as readonly string[]).includes(CONSUMER) &&
    (def.type.startsWith("order.") ||
      def.type.startsWith("booking.") ||
      def.type === "vendor.updated");
  if (!consumed) return { links: 0, records: 0 };
  const parsed = parseEvent(def as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as { type: string; occurredAt: string; data: Record<string, unknown> };

  return deps.vendorActions.transaction(async (tx) => {
    if (event.type === "vendor.updated") {
      const vendorId = String(event.data["vendorId"]).toLowerCase();
      const staff = (event.data["staff"] ?? []) as {
        staffId: string;
        active: boolean;
        phoneVerified: boolean;
      }[];
      // Any change for a member (removed, number removed, role or locations changed) voids what
      // was texted to them; fresh links and buttons carry their new standing.
      let links = 0;
      let records = 0;
      for (const member of staff) {
        const voided = await tx.voidStaffActions(vendorId, member.staffId.toLowerCase());
        links += voided.links;
        records += voided.records;
      }
      return { links, records };
    }
    const order = event.type.startsWith("order.");
    const refId = String(event.data[order ? "orderId" : "bookingId"]).toLowerCase();
    return tx.voidRefActions(order ? "order" : "booking", refId, new Date(event.occurredAt));
  });
}

// Retention ----------------------------------------------------------------------------------------

/**
 * The retention function for `authsec.command_signals`: removes signals older than the longest
 * window that counts them (`SIGNAL_RETENTION_MINUTES`), in batches, and returns how many went.
 * Safe at any time: a removed signal is past every window, so no count changes. Not scheduled yet:
 * a cron trigger or an admin job calls it when one is wired (CLAUDE.md, "Not built yet").
 */
export async function removeOldCommandSignals(deps: VendorActionDeps): Promise<number> {
  let removed = 0;
  for (let batch = 0; batch < SIGNAL_RETENTION_MAX_BATCHES; batch++) {
    const count = await deps.vendorActions.deleteOldSignals(
      SIGNAL_RETENTION_MINUTES,
      SIGNAL_RETENTION_BATCH,
    );
    removed += count;
    if (count < SIGNAL_RETENTION_BATCH) break;
  }
  return removed;
}
