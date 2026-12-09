import { describe, expect, it } from "vitest";

import {
  ACTIVE_BLOCKS_SQL,
  APPROVALS_VOID_SQL,
  APPROVAL_INSERT_SQL,
  APPROVAL_REDEEM_SQL,
  APPROVAL_RETRY_SQL,
  APPROVAL_SPENT_SQL,
  BLOCK_INSERT_SQL,
  BLOCKS_LIFT_SQL,
  LINK_USE_SQL,
  PIN_FAILED_SQL,
  PIN_FOR_UPDATE_SQL,
  PIN_INSERT_SQL,
  PIN_REHASH_SQL,
  PIN_REPLACE_SQL,
  PIN_SQL,
  PIN_VERIFIED_SQL,
  postgresPinStore,
  VAULT_PASS_INSERT_SQL,
  VAULT_PASS_REDEEM_SQL,
  VAULT_PASS_RETRY_SQL,
  VAULT_PASSES_VOID_SQL,
  VAULT_WRONG_PIN_SQL,
  VAULT_WRONG_PINS_CLEAR_SQL,
  BLOCKS_OF_KINDS_SQL,
  BLOCKS_SQL,
  LINK_SQL,
  postgresStore,
  STAFF_SEEN_RETENTION_SQL,
  STAFF_SEEN_SQL,
  STAFF_SQL,
  VENDOR_STAFF_SQL,
  VENDOR_STATUS_SQL,
  withSystemActor,
  CONSUMPTION_INSERT_SQL,
  CONSUMPTION_SQL,
  isConsumptionKeyTaken,
  EVENT_RECORD_SQL,
  VENDOR_STAFF_CLEAR_SQL,
  VENDOR_STAFF_DROP_SQL,
  VENDOR_STAFF_SYNC_SQL,
  VENDOR_STATUS_ROW_SQL,
  VENDOR_STATUS_SAVE_SQL,
} from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap from "../../../infra/db/tests/06_authsec_queries.sql?raw";
import pgtap1b from "../../../infra/db/tests/07_authsec_slice1b.sql?raw";
import pgtapSync from "../../../infra/db/tests/48_authsec_vendor_sync.sql?raw";
import pgtap2 from "../../../infra/db/tests/08_authsec_pins.sql?raw";
import pgtapVault from "../../../infra/db/tests/36_authsec_vault.sql?raw";
import migrationVault from "../../../infra/db/migrations/0036_authsec_vault.sql?raw";
import migration2 from "../../../infra/db/migrations/0008_authsec_pins.sql?raw";
import pgtap3 from "../../../infra/db/tests/09_authsec_slice3.sql?raw";
import migration3 from "../../../infra/db/migrations/0009_authsec_slice3.sql?raw";
import pgtap4 from "../../../infra/db/tests/10_authsec_staff_approvals.sql?raw";
import pgtap40 from "../../../infra/db/tests/40_authsec_booking_link_queries.sql?raw";
import migration4 from "../../../infra/db/migrations/0010_authsec_staff_approvals.sql?raw";
import { APPROVAL_MINUTES, MAX_PIN_TRIES } from "../src/pins";
import { VAULT_LINK_MINUTES } from "../src/secure-links";
import { VAULT_PASS_MINUTES } from "../src/vault";
import {
  BLOCK_FOR_UPDATE_SQL,
  BLOCK_LIFT_SQL,
  FREEZE_INSERT_SQL,
  FREEZES_ACTIVE_SQL,
  FREEZES_LIFT_OWN_SQL,
  LINK_COUNT_SQL,
  LINK_INSERT_SQL,
  LINK_ISSUED_SQL,
  LINK_LIVE_SQL,
  LINK_OTP_VERIFIED_SQL,
  LINK_REKEY_SQL,
  LINKS_REF_END_SQL,
  LINKS_VOID_SQL,
  OTP_BY_KEY_SQL,
  OTP_CANCEL_OPEN_SQL,
  OTP_CONSUME_SQL,
  OTP_COUNT_SQL,
  OTP_FAIL_SQL,
  OTP_FOR_UPDATE_SQL,
  OTP_INSERT_SQL,
  SECURITY_EVENT_SQL,
  SIM_UNLIFTED_SQL,
  STAFF_APPROVAL_BY_KEY_SQL,
  STAFF_APPROVAL_INSERT_SQL,
  STAFF_APPROVALS_BY_REDEEM_KEY_SQL,
  STAFF_APPROVALS_FOR_UPDATE_SQL,
  STAFF_APPROVALS_REDEEM_SQL,
  STAFF_LIFT_APPROVALS_VOID_SQL,
  STAFF_SOLO_SQL,
  SUBJECT_LOCK_SQL,
  HOLDER_PIN_FAIL_SQL,
  HOLDER_PIN_FAILURES_SQL,
} from "../src/db";
import { STAFF_APPROVAL_HOURS } from "../src/staff-approvals";
import {
  ACTION_RECORD_BY_KEY_SQL,
  ACTION_RECORD_FOR_UPDATE_SQL,
  ACTION_RECORD_INSERT_SQL,
  ACTION_RECORD_REKEY_SQL,
  ACTION_RECORD_USE_SQL,
  PHONE_BLOCKS_SQL,
  PHONE_LINKS_VOID_SQL,
  PHONE_RECORDS_VOID_SQL,
  postgresVendorStore,
  REF_LINKS_VOID_SQL,
  REF_RECORDS_VOID_SQL,
  SIGNAL_COUNT_SQL,
  SIGNAL_RETENTION_SQL,
  SIGNAL_INSERT_SQL,
  STAFF_LINKS_VOID_SQL,
  STAFF_RECORDS_VOID_SQL,
  STEP_UP_INSERT_SQL,
  VENDOR_LINK_BY_KEY_SQL,
  VENDOR_LINK_COLUMNS,
  VENDOR_LINK_FIND_SQL,
  VENDOR_LINK_FOR_UPDATE_SQL,
  VENDOR_LINK_INSERT_SQL,
  VENDOR_LINK_REKEY_SQL,
  VENDOR_LINK_USE_SQL,
  VENDOR_LINKS_RECENT_SQL,
  VENDOR_LINKS_VOID_FOR_SQL,
  VENDOR_STAFF_ONE_SQL,
} from "../src/db";
import pgtap5 from "../../../infra/db/tests/11_authsec_vendor_actions.sql?raw";
import migration5 from "../../../infra/db/migrations/0011_authsec_vendor_actions.sql?raw";
import pgtap12 from "../../../infra/db/tests/12_authsec_vendor_display.sql?raw";
import migration12 from "../../../infra/db/migrations/0012_authsec_vendor_display.sql?raw";
import {
  ACTION_RECORD_HOURS,
  PAUSE_LINK_MINUTES,
  READY_LINK_HOURS,
  SIGNAL_RETENTION_MINUTES,
} from "../src/vendor-actions";
import {
  BlockKind,
  CommandSignalKind,
  MAX_CENTS,
  OtpPurpose,
  VendorActionKind,
  SECURE_LINK_PURPOSES_BY_CALLER,
  StaffApprovalAction,
  Settings,
  SETTINGS_DEFAULTS,
} from "@heydovo/contracts";
import { NOW } from "./helpers";

/**
 * The data module against a recording connection: the transaction frame, the system context, one
 * parameterised statement per query, and row checks. The SQL itself runs against real Postgres in
 * infra/db/tests/05_authsec_slice1.sql (scripts/db-test.sh).
 */

interface Recorded {
  text: string;
  values: readonly unknown[];
}

function recorder(answers: Record<string, unknown[]> = {}, failOn?: string) {
  const queries: Recorded[] = [];
  let ended = 0;
  let connects = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (failOn !== undefined && text.includes(failOn)) return Promise.reject(new Error("boom"));
      const key = Object.keys(answers).find((fragment) => text.includes(fragment));
      return Promise.resolve({ rows: key === undefined ? [] : (answers[key] ?? []) });
    },
    end() {
      ended += 1;
      return Promise.resolve();
    },
  };
  return {
    queries,
    ended: () => ended,
    connects: () => connects,
    connect: () => {
      connects += 1;
      return Promise.resolve(connection);
    },
  };
}

describe("withSystemActor", () => {
  it("runs the work in one read-only transaction as actor kind system, then closes", async () => {
    const db = recorder();
    const result = await withSystemActor(db.connect, async (q) => {
      await q.query("select 1", []);
      return "done";
    });
    expect(result).toBe("done");
    expect(db.queries).toEqual([
      { text: "begin transaction read only", values: [] },
      { text: "select set_config('app.actor_kind', $1, true)", values: ["system"] },
      { text: "select 1", values: [] },
      { text: "commit", values: [] },
    ]);
    expect(db.ended()).toBe(1);
  });

  it("rolls back and closes when the work fails, and passes the failure on", async () => {
    const db = recorder({}, "select 1");
    await expect(withSystemActor(db.connect, (q) => q.query("select 1", []))).rejects.toThrow(
      "boom",
    );
    expect(db.queries.at(-1)).toEqual({ text: "rollback", values: [] });
    expect(db.ended()).toBe(1);
  });

  it("does not run the work when the context cannot be set", async () => {
    const db = recorder({}, "set_config");
    let ran = false;
    await expect(
      withSystemActor(db.connect, () => {
        ran = true;
        return Promise.resolve();
      }),
    ).rejects.toThrow();
    expect(ran).toBe(false);
    expect(db.ended()).toBe(1);
  });
});

describe("postgresStore", () => {
  const linkId = uuidv7();
  const userId = uuidv7();
  const refId = uuidv7();
  const hash = "a".repeat(64);

  it("finds a link by its token hash, as the only parameter", async () => {
    const db = recorder({
      "authsec.secure_links": [
        {
          id: linkId,
          user_id: userId,
          purpose: "pin_approve",
          ref_type: "order",
          ref_id: refId,
          amount_cents: 4250,
          summary_hash: "ab".repeat(32),
          expires_at: new Date(NOW),
          used_at: null,
          otp_required: false,
          otp_verified_at: "2026-12-02T11:59:00.000Z",
        },
      ],
    });
    const link = await postgresStore(db.connect).findLinkByTokenHash(hash);
    expect(link).toEqual({
      id: linkId,
      userId,
      purpose: "pin_approve",
      refType: "order",
      refId,
      amountCents: 4250,
      summaryHash: "ab".repeat(32),
      expiresAt: new Date(NOW),
      usedAt: undefined,
      otpRequired: false,
      otpVerifiedAt: new Date("2026-12-02T11:59:00.000Z"),
    });
    const lookup = db.queries.find((q) => q.text.includes("authsec.secure_links"));
    expect(lookup?.values).toEqual([hash]);
    expect(lookup?.text).toContain("where token_hash = $1");
    expect(lookup?.text).not.toContain(hash);
  });

  it("answers nothing for an unknown hash, and refuses a malformed row", async () => {
    expect(await postgresStore(recorder().connect).findLinkByTokenHash(hash)).toBeUndefined();
    const bad = recorder({ "authsec.secure_links": [{ id: "x" }] });
    await expect(postgresStore(bad.connect).findLinkByTokenHash(hash)).rejects.toThrow();
    expect(bad.queries.at(-1)?.text).toBe("rollback");
  });

  it("lists a subject's blocks newest first with a limit, all as parameters", async () => {
    const blockId = uuidv7();
    const db = recorder({
      "authsec.blocks": [
        {
          id: blockId,
          subject_type: "user",
          subject_id: userId,
          kind: "frozen",
          set_at: new Date(NOW),
          until: null,
          lifted_at: null,
        },
      ],
    });
    const rows = await postgresStore(db.connect).listBlocks("user", userId, 50);
    expect(rows).toEqual([
      {
        id: blockId,
        subjectType: "user",
        subjectId: userId,
        kind: "frozen",
        setAt: new Date(NOW),
        until: undefined,
        liftedAt: undefined,
      },
    ]);
    const query = db.queries.find((q) => q.text.includes("authsec.blocks"));
    expect(query?.values).toEqual(["user", userId, 50]);
    expect(query?.text).toContain("order by set_at desc");
  });

  it("lists only the asked-for kinds, with the kinds as one array parameter", async () => {
    const db = recorder();
    await postgresStore(db.connect).listBlocksOfKinds("user", userId, ["sim_change", "frozen"], 50);
    const query = db.queries.find((q) => q.text.includes("authsec.blocks"));
    expect(query?.text).toBe(BLOCKS_OF_KINDS_SQL);
    expect(query?.values).toEqual(["user", userId, ["sim_change", "frozen"], 50]);
  });

  it("reads a staff record and the vendor index by the sign-in's id", async () => {
    const authUserId = crypto.randomUUID();
    const vendorId = uuidv7();
    const staffId = uuidv7();
    const locationId = uuidv7();
    const db = recorder({
      "authsec.staff_roles": [
        { auth_user_id: authUserId, role: "finance", email: "f@heydovo.test" },
      ],
      "authsec.vendor_staff_index": [
        {
          auth_user_id: authUserId,
          vendor_id: vendorId,
          staff_id: staffId,
          role: "staff",
          location_ids: [locationId],
        },
      ],
    });
    const store = postgresStore(db.connect);
    expect(await store.findStaffRole(authUserId)).toEqual({
      authUserId,
      role: "finance",
      email: "f@heydovo.test",
    });
    expect(await store.findVendorStaff(authUserId)).toEqual([
      { authUserId, vendorId, staffId, role: "staff", locationIds: [locationId] },
    ]);
    expect(await postgresStore(recorder().connect).findStaffRole(authUserId)).toBeUndefined();
    for (const q of db.queries.filter((query) => query.text.includes("authsec."))) {
      expect(q.values).toEqual([authUserId]);
    }
    // Each read is its own short transaction on its own connection.
    expect(db.connects()).toBe(2);
    expect(db.ended()).toBe(2);
  });

  it("refuses a role outside the contract", async () => {
    const db = recorder({
      "authsec.staff_roles": [{ auth_user_id: crypto.randomUUID(), role: "admin", email: "x@y.z" }],
    });
    await expect(postgresStore(db.connect).findStaffRole(crypto.randomUUID())).rejects.toThrow();
  });
});

describe("slice 1b's statements (D-083, D-084)", () => {
  const sessionId = crypto.randomUUID();
  const authUserId = crypto.randomUUID();
  const signedInAt = new Date(NOW - 60_000);

  it("runs a write in a read-write transaction, as actor kind system", async () => {
    const db = recorder();
    await withSystemActor(db.connect, (q) => q.query("select 1", []), "write");
    expect(db.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      "select set_config('app.actor_kind', $1, true)",
      "select 1",
      "commit",
    ]);
  });

  it("touches a staff session with one parameterised statement, in a write transaction", async () => {
    const db = recorder({ "authsec.staff_session_seen": [{ session_id: sessionId }] });
    expect(
      await postgresStore(db.connect).touchStaffSession(sessionId, authUserId, signedInAt, 30),
    ).toBe(true);
    expect(db.queries[0]?.text).toBe("begin transaction read write");
    const query = db.queries.find((q) => q.text === STAFF_SEEN_SQL);
    expect(query?.values).toEqual([sessionId, authUserId, signedInAt.toISOString(), 30]);
  });

  it("answers false (idle) when the statement returns no row, or another session", async () => {
    const store = postgresStore(recorder().connect);
    expect(await store.touchStaffSession(sessionId, authUserId, signedInAt, 30)).toBe(false);
    const other = recorder({ "authsec.staff_session_seen": [{ session_id: crypto.randomUUID() }] });
    expect(
      await postgresStore(other.connect).touchStaffSession(sessionId, authUserId, signedInAt, 30),
    ).toBe(false);
  });

  it("removes idle sessions in one bounded statement and counts them", async () => {
    const db = recorder({
      "authsec.staff_session_seen": [{ session_id: sessionId }, { session_id: authUserId }],
    });
    expect(await postgresStore(db.connect).deleteIdleStaffSessions(30, 1000)).toBe(2);
    const query = db.queries.find((q) => q.text === STAFF_SEEN_RETENTION_SQL);
    expect(query?.values).toEqual([30, 1000]);
    expect(db.queries[0]?.text).toBe("begin transaction read write");
  });

  it("reads a vendor's status from the cache, read only; none is undefined; a bad one throws", async () => {
    const vendorId = uuidv7();
    const db = recorder({ "authsec.vendor_status_cache": [{ status: "paused" }] });
    expect(await postgresStore(db.connect).findVendorStatus(vendorId)).toBe("paused");
    expect(db.queries[0]?.text).toBe("begin transaction read only");
    expect(db.queries.find((q) => q.text === VENDOR_STATUS_SQL)?.values).toEqual([vendorId]);
    expect(await postgresStore(recorder().connect).findVendorStatus(vendorId)).toBeUndefined();
    const bad = recorder({ "authsec.vendor_status_cache": [{ status: "suspended" }] });
    await expect(postgresStore(bad.connect).findVendorStatus(vendorId)).rejects.toThrow();
  });
});

describe("the SQL, as run against Postgres", () => {
  it("is exactly what infra/db/tests/06_authsec_queries.sql runs as svc_auth_app", () => {
    for (const sql of [LINK_SQL, BLOCKS_SQL, BLOCKS_OF_KINDS_SQL, STAFF_SQL, VENDOR_STAFF_SQL]) {
      expect(pgtap).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("is exactly what infra/db/tests/07_authsec_slice1b.sql runs as svc_auth_app", () => {
    for (const sql of [STAFF_SEEN_SQL, STAFF_SEEN_RETENTION_SQL, VENDOR_STATUS_SQL]) {
      expect(pgtap1b).toContain(`$sql$${sql}$sql$`);
    }
  });
  it("is exactly what infra/db/tests/48_authsec_vendor_sync.sql runs as svc_auth_app (D-197)", () => {
    for (const sql of [
      EVENT_RECORD_SQL,
      VENDOR_STATUS_ROW_SQL,
      VENDOR_STATUS_SAVE_SQL,
      VENDOR_STAFF_SYNC_SQL,
      VENDOR_STAFF_DROP_SQL,
      VENDOR_STAFF_CLEAR_SQL,
    ]) {
      expect(pgtapSync).toContain(`$sql$${sql}$sql$`);
    }
  });
  it("is exactly what infra/db/tests/08_authsec_pins.sql runs as svc_auth_app", () => {
    for (const sql of [
      PIN_SQL,
      PIN_FOR_UPDATE_SQL,
      PIN_INSERT_SQL,
      PIN_FAILED_SQL,
      PIN_VERIFIED_SQL,
      PIN_REHASH_SQL,
      PIN_REPLACE_SQL,
      LINK_USE_SQL,
      APPROVAL_INSERT_SQL,
      APPROVAL_REDEEM_SQL,
      APPROVAL_RETRY_SQL,
      APPROVAL_SPENT_SQL,
      BLOCK_INSERT_SQL,
      BLOCKS_LIFT_SQL,
      ACTIVE_BLOCKS_SQL,
      APPROVALS_VOID_SQL,
    ]) {
      expect(pgtap2).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("0008's limits are the service's: 5 tries, 10 minutes", () => {
    expect(MAX_PIN_TRIES).toBe(5);
    expect(APPROVAL_MINUTES).toBe(10);
    expect(migration2).toContain("failed_attempts between 0 and 5");
    expect(migration2).toContain("(locked_at is null) = (failed_attempts < 5)");
    expect(migration2).toContain("expires_at <= created_at + interval '10 minutes'");
    expect(migration2).toContain("voided_at timestamptz");
    expect(migration2).toContain(
      "revoke delete on authsec.pins, authsec.pin_approvals from svc_auth_app",
    );
  });
});

describe("postgresPinStore (slice 2)", () => {
  const userId = uuidv7();
  const linkId = uuidv7();
  const refId = uuidv7();
  const cardId = uuidv7();
  const phc = "$argon2id$v=19$m=19456,t=2,p=1$MDEyMzQ1Njc4OWFiY2RlZg$" + "A".repeat(43);
  const summary = "ab".repeat(32);
  const pinRecord = {
    user_id: userId,
    pin_hash: phc,
    pepper_version: 1,
    set_at: "2026-12-01T12:00:00.000Z",
    failed_attempts: 2,
    locked_at: null,
    reset_required_at: null,
    reset_at: null,
    last_verified_at: new Date(NOW),
    last_spend_at: null,
  };

  it("reads a PIN read only, and maps its row", async () => {
    const db = recorder({ "from authsec.pins": [pinRecord] });
    const pin = await postgresPinStore(db.connect).findPin(userId);
    expect(pin).toMatchObject({ userId, pinHash: phc, pepperVersion: 1, failedAttempts: 2 });
    expect(pin?.lastVerifiedAt).toEqual(new Date(NOW));
    expect(db.queries[0]?.text).toBe("begin transaction read only");
    expect(db.queries.find((q) => q.text === PIN_SQL)?.values).toEqual([userId]);
    expect(await postgresPinStore(recorder().connect).findPin(userId)).toBeUndefined();
  });

  it("runs every PIN statement with its parameters inside one write transaction", async () => {
    const db = recorder({
      "for update": [pinRecord],
      "failed_attempts + 1": [{ failed_attempts: 3, locked: false }],
      "set used_at": [
        {
          id: linkId,
          user_id: userId,
          ref_type: "order",
          ref_id: refId,
          amount_cents: 4250,
          summary_hash: summary,
        },
      ],
      "insert into authsec.pin_approvals": [{ expires_at: new Date(NOW + 600_000) }],
      "sum(amount_cents)": [{ spent: 1200 }],
      "insert into authsec.pins": [{ user_id: userId }],
      "lifted_at = now()": [{ kind: "locked" }],
    });
    const since = new Date(NOW - 3_600_000);
    const until = new Date(NOW + 86_400_000);
    const result = await postgresPinStore(db.connect).transaction(async (tx) => {
      expect(await tx.pinForUpdate(userId)).toMatchObject({ userId });
      expect(await tx.activeBlocks(userId, ["frozen"])).toEqual([]);
      expect(await tx.spentSince(userId, since)).toBe(1200);
      expect(await tx.insertPin(userId, phc, 1)).toBe(true);
      expect(await tx.recordFailure(userId, 5)).toEqual({ failedAttempts: 3, locked: false });
      await tx.recordSuccess(userId, true);
      await tx.rehash(userId, phc, 2, 1);
      await tx.replacePin(userId, phc, 2);
      expect(await tx.useLink(linkId)).toEqual({
        id: linkId,
        userId,
        refType: "order",
        refId,
        amountCents: 4250,
        summaryHash: summary,
      });
      const approval = {
        id: uuidv7(),
        approvalHash: "c".repeat(64),
        linkId,
        userId,
        refType: "order" as const,
        refId,
        amountCents: 4050,
        summaryHash: summary,
        pointsUsed: 2,
        savedCardId: cardId,
        validMinutes: 10,
      };
      expect(await tx.insertApproval(approval)).toEqual({ expiresAt: new Date(NOW + 600_000) });
      expect(await tx.voidApprovals(userId)).toBe(0);
      await tx.insertBlock(userId, "post_reset_cap", until);
      expect(await tx.liftBlocks(userId, ["locked", "reset_required"])).toEqual(["locked"]);
      return "done";
    });
    expect(result).toBe("done");
    expect(db.queries[0]?.text).toBe("begin transaction read write");
    expect(db.queries.at(-1)?.text).toBe("commit");
    const values = (sql: string) => db.queries.find((q) => q.text === sql)?.values;
    expect(values(PIN_FOR_UPDATE_SQL)).toEqual([userId]);
    expect(values(APPROVAL_SPENT_SQL)).toEqual([userId, since.toISOString()]);
    expect(values(PIN_INSERT_SQL)).toEqual([userId, phc, 1]);
    expect(values(PIN_FAILED_SQL)).toEqual([userId, 5]);
    expect(values(PIN_VERIFIED_SQL)).toEqual([userId, true]);
    expect(values(PIN_REHASH_SQL)).toEqual([userId, phc, 2, 1]);
    expect(values(PIN_REPLACE_SQL)).toEqual([userId, phc, 2]);
    expect(values(LINK_USE_SQL)).toEqual([linkId]);
    expect(values(APPROVAL_INSERT_SQL)?.slice(1)).toEqual([
      "c".repeat(64),
      linkId,
      userId,
      "order",
      refId,
      4050,
      summary,
      10,
      2,
      cardId,
    ]);
    expect(values(BLOCK_INSERT_SQL)?.slice(1)).toEqual([
      userId,
      "post_reset_cap",
      until.toISOString(),
    ]);
    expect(values(BLOCKS_LIFT_SQL)).toEqual([userId, ["locked", "reset_required"]]);
    expect(values(APPROVALS_VOID_SQL)).toEqual([userId]);
    expect(values(ACTIVE_BLOCKS_SQL)).toEqual([userId, ["frozen"]]);
  });

  it("answers no row as undefined or false, and runs a read-only transaction when asked", async () => {
    const db = recorder();
    await postgresPinStore(db.connect).transaction(async (tx) => {
      expect(await tx.pinForUpdate(userId)).toBeUndefined();
      expect(await tx.useLink(linkId)).toBeUndefined();
      expect(await tx.insertPin(userId, phc, 1)).toBe(false);
      await tx.insertBlock(userId, "locked", undefined);
    }, "read");
    expect(db.queries[0]?.text).toBe("begin transaction read only");
    expect(db.queries.find((q) => q.text === BLOCK_INSERT_SQL)?.values[3]).toBeNull();
  });

  it("writes an event to authsec.outbox in the transaction", async () => {
    const db = recorder();
    const envelope = { id: uuidv7(), type: "pin.set", data: { userId } };
    await postgresPinStore(db.connect).transaction((tx) =>
      tx.writeEvent(envelope as unknown as Parameters<typeof tx.writeEvent>[0]),
    );
    const insert = db.queries.find((q) => q.text.startsWith("insert into authsec.outbox"));
    expect(insert?.values).toEqual([envelope.id, "pin.set", JSON.stringify(envelope)]);
  });

  it("redeems with the update first, then answers a retry with the second statement", async () => {
    const approvalHash = "d".repeat(64);
    const bound = {
      userId,
      refType: "order" as const,
      refId,
      amountCents: 4250,
      pointsUsed: 0,
      savedCardId: undefined,
    };
    const first = recorder({ "set redeemed_at": [{ id: uuidv7() }] });
    const store = postgresPinStore(first.connect);
    expect(await store.redeemApproval(approvalHash, bound, "hold:k-1")).toBe(true);
    expect(first.queries[0]?.text).toBe("begin transaction read write");
    expect(first.queries.some((q) => q.text === APPROVAL_RETRY_SQL)).toBe(false);
    expect(first.queries.find((q) => q.text === APPROVAL_REDEEM_SQL)?.values).toEqual([
      approvalHash,
      userId,
      "order",
      refId,
      4250,
      "hold:k-1",
      0,
      null,
    ]);
    const retry = recorder({ "and redeem_key =": [{ id: uuidv7() }] });
    expect(
      await postgresPinStore(retry.connect).redeemApproval(approvalHash, bound, "hold:k-1"),
    ).toBe(true);
    const none = postgresPinStore(recorder().connect);
    expect(await none.redeemApproval(approvalHash, bound, "hold:k-1")).toBe(false);
  });
});

describe("postgresPinStore, the Vault (D-156)", () => {
  const userId = uuidv7();
  const linkId = uuidv7();
  const cardId = uuidv7();
  const passHash = "e".repeat(64);

  it("counts a wrong try on a vault link, stores a pass, voids passes and clears kept tries", async () => {
    const db = recorder({
      "set wrong_pins = least": [{ id: linkId }],
      "insert into authsec.vault_passes": [{ expires_at: new Date(NOW + 300_000) }],
      "update authsec.vault_passes set voided_at": [{ id: uuidv7() }, { id: uuidv7() }],
      "set wrong_pins = 0": [{ id: linkId }],
    });
    await postgresPinStore(db.connect).transaction(async (tx) => {
      await tx.countVaultWrongPin(linkId);
      const pass = { id: uuidv7(), passHash, linkId, userId, action: "remove_card" as const, cardId, validMinutes: 5 };
      expect(await tx.insertVaultPass(pass)).toEqual({ expiresAt: new Date(NOW + 300_000) });
      await tx.insertVaultPass({ ...pass, action: "open", cardId: undefined });
      expect(await tx.voidVaultPasses(userId)).toBe(2);
      expect(await tx.clearVaultWrongPins(userId)).toBe(1);
    });
    const all = (sql: string) => db.queries.filter((q) => q.text === sql).map((q) => q.values);
    expect(all(VAULT_WRONG_PIN_SQL)).toEqual([[linkId]]);
    expect(all(VAULT_PASS_INSERT_SQL).map((v) => v.slice(1))).toEqual([
      [passHash, linkId, userId, "remove_card", cardId, 5],
      [passHash, linkId, userId, "open", null, 5],
    ]);
    expect(all(VAULT_PASSES_VOID_SQL)).toEqual([[userId]]);
    expect(all(VAULT_WRONG_PINS_CLEAR_SQL)).toEqual([[userId]]);
  }); // prettier-ignore

  it("refuses to count a wrong try on a link that is not a vault link (no row), so the try's transaction fails", async () => {
    const db = recorder();
    await expect(
      postgresPinStore(db.connect).transaction((tx) => tx.countVaultWrongPin(linkId)),
    ).rejects.toThrow("no vault link");
    expect(db.queries.at(-1)?.text).toBe("rollback");
  });

  it("redeems a pass with the update first, then answers a retry with the second statement", async () => {
    const bound = { userId, action: "set_default" as const, cardId };
    const first = recorder({ "set redeemed_at": [{ id: uuidv7() }] });
    expect(await postgresPinStore(first.connect).redeemVaultPass(passHash, bound, "vault:k-1")).toBe(true);
    expect(first.queries[0]?.text).toBe("begin transaction read write");
    expect(first.queries.some((q) => q.text === VAULT_PASS_RETRY_SQL)).toBe(false);
    expect(first.queries.find((q) => q.text === VAULT_PASS_REDEEM_SQL)?.values).toEqual([passHash, userId, "set_default", cardId, "vault:k-1"]);
    const retry = recorder({ "and redeem_key =": [{ id: uuidv7() }] });
    expect(await postgresPinStore(retry.connect).redeemVaultPass(passHash, { userId, action: "open", cardId: undefined }, "vault:k-1")).toBe(true);
    expect(retry.queries.find((q) => q.text === VAULT_PASS_RETRY_SQL)?.values).toEqual([passHash, userId, "open", null, "vault:k-1"]);
    expect(await postgresPinStore(recorder().connect).redeemVaultPass(passHash, bound, "vault:k-1")).toBe(false);
  }); // prettier-ignore

  it("is exactly what infra/db/tests/36_authsec_vault.sql runs as svc_auth_app", () => {
    for (const sql of [
      VAULT_WRONG_PIN_SQL,
      VAULT_WRONG_PINS_CLEAR_SQL,
      VAULT_PASS_INSERT_SQL,
      VAULT_PASSES_VOID_SQL,
      VAULT_PASS_REDEEM_SQL,
      VAULT_PASS_RETRY_SQL,
      PIN_VERIFIED_SQL,
      APPROVAL_INSERT_SQL,
      APPROVAL_REDEEM_SQL,
      APPROVAL_RETRY_SQL,
    ]) {
      expect(pgtapVault).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("0036's limits are the service's: the vault link 15 minutes, a pass 5, tries at most 5, points at most 3", () => {
    expect(VAULT_LINK_MINUTES).toBe(15);
    expect(VAULT_PASS_MINUTES).toBe(5);
    expect(migrationVault).toContain("purpose <> 'vault' or expires_at <= created_at + interval '15 minutes'");
    expect(migrationVault).toContain("expires_at <= created_at + interval '5 minutes'");
    expect(migrationVault).toContain("wrong_pins between 0 and 5");
    expect(migrationVault).toContain("points_used between 0 and 3");
    expect(migrationVault).toContain("revoke update, delete on authsec.vault_passes from svc_auth_app");
    expect(migrationVault).toContain("grant update (redeemed_at, redeem_key, voided_at) on authsec.vault_passes to svc_auth_app");
    for (const action of ["open", "add_card", "set_default", "remove_card"]) {
      expect(migrationVault).toContain(`'${action}'`);
    }
  }); // prettier-ignore
});

const SLICE3_SQL = [
  SUBJECT_LOCK_SQL,
  LINK_ISSUED_SQL,
  LINK_REKEY_SQL,
  LINK_COUNT_SQL,
  LINK_LIVE_SQL,
  LINK_INSERT_SQL,
  LINKS_VOID_SQL,
  FREEZE_INSERT_SQL,
  FREEZES_ACTIVE_SQL,
  FREEZES_LIFT_OWN_SQL,
  BLOCK_FOR_UPDATE_SQL,
  BLOCK_LIFT_SQL,
  SECURITY_EVENT_SQL,
  OTP_COUNT_SQL,
  OTP_BY_KEY_SQL,
  OTP_CANCEL_OPEN_SQL,
  OTP_INSERT_SQL,
  OTP_FOR_UPDATE_SQL,
  OTP_FAIL_SQL,
  OTP_CONSUME_SQL,
  LINK_OTP_VERIFIED_SQL,
  SIM_UNLIFTED_SQL,
];

describe("the booking pages' statement (D-169 M2)", () => {
  it("is exactly what infra/db/tests/40_authsec_booking_link_queries.sql runs as svc_auth_app", () => {
    expect(pgtap40).toContain(`$sql$${LINKS_REF_END_SQL}$sql$`);
  });

  it("ends one person's live links of one purpose and booking, voided only when asked", async () => {
    const id = uuidv7();
    const db = recorder({ [LINKS_REF_END_SQL]: [{ id }] });
    const user = uuidv7();
    const booking = uuidv7();
    const n = await postgresPinStore(db.connect).transaction((tx) =>
      tx.endRefLinks(user, "final_price", "booking", booking, false),
    );
    expect(n).toBe(1);
    expect(valuesOf(db, LINKS_REF_END_SQL)).toEqual([
      user,
      "final_price",
      "booking",
      booking,
      false,
    ]);
  });
});

describe("the consume key's statements (0042; D-172 items 6 to 8)", () => {
  it("are exactly what infra/db/tests/06_authsec_queries.sql runs as svc_auth_app", () => {
    for (const sql of [CONSUMPTION_SQL, CONSUMPTION_INSERT_SQL]) {
      expect(pgtap).toContain(`$sql$${sql}$sql$`);
    }
    expect(CONSUMPTION_INSERT_SQL).not.toContain("on conflict");
  });

  it("reads the kept answer by user and key, and inserts it with its six values", async () => {
    const user = uuidv7();
    const booking = uuidv7();
    const db = recorder({ [CONSUMPTION_SQL]: [{ ref_id: booking, consumed: 2 }] });
    const store = postgresPinStore(db.connect);
    await expect(
      store.transaction((tx) => tx.findConsumption(user, "consume:k:1")),
    ).resolves.toEqual({ refId: booking, consumed: 2 });
    expect(valuesOf(db, CONSUMPTION_SQL)).toEqual([user, "consume:k:1"]);
    await store.transaction((tx) =>
      tx.insertConsumption({
        userId: user,
        idempotencyKey: "consume:k:1",
        purpose: "final_price",
        refType: "booking",
        refId: booking,
        consumed: 0,
      }),
    );
    expect(valuesOf(db, CONSUMPTION_INSERT_SQL)).toEqual([
      user,
      "consume:k:1",
      "final_price",
      "booking",
      booking,
      0,
    ]);
    const none = recorder();
    await expect(
      postgresPinStore(none.connect).transaction((tx) => tx.findConsumption(user, "consume:k:2")),
    ).resolves.toBeUndefined();
  });

  it("only the key's own 23505 is a replay", () => {
    expect(isConsumptionKeyTaken({ code: "23505", constraint: "link_consumptions_key" })).toBe(
      true,
    );
    expect(isConsumptionKeyTaken({ code: "23505", constraint: "secure_links_token_hash" })).toBe(
      false,
    );
    expect(isConsumptionKeyTaken({ code: "40001", constraint: "link_consumptions_key" })).toBe(
      false,
    );
    expect(isConsumptionKeyTaken(new Error("boom"))).toBe(false);
    expect(isConsumptionKeyTaken(null)).toBe(false);
  });
});

describe("slice 3's statements (link creation, codes, freezes)", () => {
  it("are exactly what infra/db/tests/09_authsec_slice3.sql runs as svc_auth_app", () => {
    for (const sql of SLICE3_SQL) expect(pgtap3).toContain(`$sql$${sql}$sql$`);
  });

  it("0009 holds the contract's issuers and purposes, and the settings' ceilings", () => {
    for (const issuer of [...Object.keys(SECURE_LINK_PURPOSES_BY_CALLER), "vendor-service"]) {
      expect(migration3).toContain(`'${issuer}'`);
    }
    for (const purpose of OtpPurpose.options) expect(migration3).toContain(`'${purpose}'`);
    // A code's life and tries can never be set past what the database allows.
    const withOtp = (otp: Record<string, number>) =>
      Settings.safeParse({ ...SETTINGS_DEFAULTS, otp: { ...SETTINGS_DEFAULTS.otp, ...otp } });
    expect(withOtp({ ttlMin: 15, maxAttempts: 10 }).success).toBe(true);
    expect(withOtp({ ttlMin: 16 }).success).toBe(false);
    expect(withOtp({ maxAttempts: 11 }).success).toBe(false);
    expect(migration3).toContain("expires_at <= created_at + interval '15 minutes'");
    expect(migration3).toContain("attempts between 0 and 10");
    expect(migration3).toContain("revoke delete on authsec.otp_challenges from svc_auth_app");
    expect(migration3).toContain(
      "for each row execute function authsec.otp_challenges_consumed_final()",
    );
    expect(migration3).toContain(
      "for each statement execute function authsec.security_events_append_only()",
    );
    expect(migration3).toContain(
      "revoke update, delete on authsec.security_events from svc_auth_app",
    );
  });

  it("runs each with its parameters in the transaction, and maps the rows", async () => {
    const userId = uuidv7();
    const linkId = uuidv7();
    const blockId = uuidv7();
    const staffId = uuidv7();
    const challengeId = uuidv7();
    const phone = "+14165550173";
    const at = new Date(NOW);
    const otpRow = {
      id: challengeId,
      phone_e164: phone,
      user_id: userId,
      link_id: linkId,
      purpose: "setup",
      code_hash: "e".repeat(64),
      created_at: at,
      expires_at: new Date(NOW + 300_000),
      attempts: 1,
      consumed_at: null,
    };
    const issued = {
      id: linkId,
      user_id: userId,
      purpose: "setup",
      ref_type: null,
      ref_id: null,
      amount_cents: null,
      summary_hash: null,
    };
    const lockedBlock = {
      id: blockId,
      subject_type: "user",
      subject_id: userId,
      kind: "frozen",
      set_at: at,
      until: null,
      lifted_at: null,
      lifted_by: null,
      cause: "not_me",
      lift_key: null,
    };
    const db = recorder({
      [SUBJECT_LOCK_SQL]: [{ locked: true }],
      [LINK_ISSUED_SQL]: [issued],
      [LINK_REKEY_SQL]: [{ expires_at: at }],
      [LINK_COUNT_SQL]: [{ n: 3 }],
      [LINK_LIVE_SQL]: [{ live: true }],
      [LINK_INSERT_SQL]: [{ expires_at: at }],
      [LINKS_VOID_SQL]: [{ id: linkId }],
      [FREEZE_INSERT_SQL]: [{ id: blockId }],
      [FREEZES_ACTIVE_SQL]: [{ id: blockId, cause: "not_me", set_at: at }],
      [SIM_UNLIFTED_SQL]: [{ n: 1 }],
      [FREEZES_LIFT_OWN_SQL]: [{ id: blockId }],
      [BLOCK_FOR_UPDATE_SQL]: [lockedBlock],
      [BLOCK_LIFT_SQL]: [{ id: blockId }],
      [OTP_COUNT_SQL]: [{ n: 2 }],
      [OTP_BY_KEY_SQL]: [otpRow],
      [OTP_CANCEL_OPEN_SQL]: [{ id: challengeId }],
      [OTP_INSERT_SQL]: [{ expires_at: at }],
      [OTP_FOR_UPDATE_SQL]: [otpRow],
      [OTP_FAIL_SQL]: [{ attempts: 2, spent: false }],
      [OTP_CONSUME_SQL]: [{ id: challengeId }],
      [LINK_OTP_VERIFIED_SQL]: [{ id: linkId }],
    });
    await postgresPinStore(db.connect).transaction(async (tx) => {
      await tx.lockSubject("authsec.links:x");
      expect(await tx.findIssuedLink("agent-orchestrator", "link:k-0001")).toMatchObject({
        id: linkId,
        refType: undefined,
        summaryHash: undefined,
      });
      expect(await tx.rekeyLink(linkId, "f".repeat(64))).toEqual({ expiresAt: at });
      expect(await tx.countLinks(userId, ["setup"], "agent-orchestrator", 60)).toBe(3);
      expect(await tx.liveLinkExists(userId, "unfreeze")).toBe(true);
      expect(
        await tx.insertLink({
          id: linkId,
          tokenHash: "f".repeat(64),
          userId,
          purpose: "setup",
          refType: undefined,
          refId: undefined,
          amountCents: undefined,
          summaryHash: undefined,
          validMinutes: 30,
          issuedBy: "agent-orchestrator",
          idempotencyKey: "link:k-0001",
        }),
      ).toEqual({ expiresAt: at });
      expect(await tx.voidLinks(userId, ["pin_approve"], undefined)).toBe(1);
      expect(await tx.insertFreeze(userId, "not_me")).toBe(blockId);
      expect(await tx.activeFreezes(userId)).toEqual([{ id: blockId, cause: "not_me", setAt: at }]);
      expect(await tx.unliftedSimChanges(userId, at, at)).toBe(1);
      expect(await tx.unliftedSimChanges(userId, undefined, at)).toBe(1);
      expect(await tx.liftOwnFreezes(userId)).toEqual([blockId]);
      expect(await tx.blockForUpdate(blockId)).toMatchObject({ kind: "frozen", cause: "not_me" });
      expect(await tx.liftBlock(blockId, staffId, "why", "lift:k-0001")).toBe(true);
      await tx.insertSecurityEvent({
        subjectType: "user",
        subjectId: userId,
        kind: "frozen",
        detail: { blockId },
      });
      expect(await tx.otpCountSince(phone, 15)).toBe(2);
      expect(await tx.otpByKey(phone, "otp:k-0001")).toMatchObject({ id: challengeId });
      expect(await tx.otpCancelOpen(phone, "vendor_staff_phone", undefined)).toBe(1);
      expect(
        await tx.otpInsert({
          id: challengeId,
          phoneE164: phone,
          userId: undefined,
          linkId: undefined,
          purpose: "vendor_staff_phone",
          codeHash: "e".repeat(64),
          idempotencyKey: "otp:k-0001",
          validMinutes: 5,
        }),
      ).toEqual({ expiresAt: at });
      expect(await tx.otpForUpdate(challengeId)).toMatchObject({ attempts: 1, linkId });
      expect(await tx.otpFail(challengeId, 5)).toEqual({ attempts: 2, spent: false });
      expect(await tx.otpConsume(challengeId)).toBe(true);
      expect(await tx.linkOtpVerified(linkId)).toBe(true);
    });
    expect(db.queries[0]?.text).toBe("begin transaction read write");
    expect(db.queries.at(-1)?.text).toBe("commit");
    const values = (sql: string) => db.queries.find((q) => q.text === sql)?.values;
    expect(values(SUBJECT_LOCK_SQL)).toEqual(["authsec.links:x"]);
    expect(values(LINK_COUNT_SQL)).toEqual([userId, ["setup"], "agent-orchestrator", 60]);
    expect(values(LINK_INSERT_SQL)).toEqual([
      linkId,
      "f".repeat(64),
      userId,
      "setup",
      null,
      null,
      null,
      null,
      30,
      "agent-orchestrator",
      "link:k-0001",
    ]);
    expect(values(LINKS_VOID_SQL)).toEqual([userId, ["pin_approve"], null]);
    expect(values(SIM_UNLIFTED_SQL)).toEqual([userId, at.toISOString(), at.toISOString()]);
    expect(db.queries.filter((q) => q.text === SIM_UNLIFTED_SQL)[1]?.values).toEqual([
      userId,
      null,
      at.toISOString(),
    ]);
    expect(values(FREEZE_INSERT_SQL)?.slice(1)).toEqual([userId, "not_me"]);
    expect(values(BLOCK_LIFT_SQL)).toEqual([blockId, staffId, "why", "lift:k-0001"]);
    expect(values(SECURITY_EVENT_SQL)?.slice(1)).toEqual([
      "user",
      userId,
      "frozen",
      JSON.stringify({ blockId }),
    ]);
    expect(values(OTP_CANCEL_OPEN_SQL)).toEqual([phone, "vendor_staff_phone", null]);
    expect(values(OTP_INSERT_SQL)).toEqual([
      challengeId,
      phone,
      null,
      null,
      "vendor_staff_phone",
      "e".repeat(64),
      "otp:k-0001",
      5,
    ]);
    expect(values(OTP_FAIL_SQL)).toEqual([challengeId, 5]);
  });

  it("answers no row as undefined or false", async () => {
    const db = recorder();
    await postgresPinStore(db.connect).transaction(async (tx) => {
      expect(await tx.findIssuedLink("agent-orchestrator", "link:k-0001")).toBeUndefined();
      const link = {
        id: uuidv7(),
        tokenHash: "f".repeat(64),
        userId: uuidv7(),
        purpose: "setup" as const,
        refType: undefined,
        refId: undefined,
        amountCents: undefined,
        summaryHash: undefined,
        validMinutes: 30,
        issuedBy: "agent-orchestrator",
        idempotencyKey: "link:k-0001",
      };
      // The key taken meanwhile: `on conflict do nothing` returns no row.
      expect(await tx.insertLink(link)).toBeUndefined();
      expect(await tx.rekeyLink(uuidv7(), "f".repeat(64))).toBeUndefined();
      expect(await tx.blockForUpdate(uuidv7())).toBeUndefined();
      expect(await tx.otpByKey("+14165550173", "otp:k-0001")).toBeUndefined();
      expect(await tx.otpForUpdate(uuidv7())).toBeUndefined();
      expect(await tx.otpConsume(uuidv7())).toBe(false);
      expect(await tx.liftBlock(uuidv7(), uuidv7(), "why", "lift:k-0001")).toBe(false);
      expect(await tx.linkOtpVerified(uuidv7())).toBe(false);
    });
  });
});

const SLICE4_SQL = [
  STAFF_APPROVAL_INSERT_SQL,
  STAFF_APPROVAL_BY_KEY_SQL,
  STAFF_APPROVALS_FOR_UPDATE_SQL,
  STAFF_APPROVALS_BY_REDEEM_KEY_SQL,
  STAFF_LIFT_APPROVALS_VOID_SQL,
  STAFF_APPROVALS_REDEEM_SQL,
  STAFF_SOLO_SQL,
];

describe("slice 4's statements (staff approvals)", () => {
  it("are exactly what infra/db/tests/10_authsec_staff_approvals.sql runs as svc_auth_app", () => {
    for (const sql of SLICE4_SQL) expect(pgtap4).toContain(`$sql$${sql}$sql$`);
  });

  it("0010 holds the contract's actions, the 24 hours and the runtime role's narrow rights", () => {
    for (const action of StaffApprovalAction.options) expect(migration4).toContain(`'${action}'`);
    expect(STAFF_APPROVAL_HOURS).toBe(24);
    expect(migration4).toContain("expires_at <= created_at + interval '24 hours'");
    expect(migration4).toContain(
      "revoke update, delete on authsec.staff_approvals from svc_auth_app",
    );
    expect(migration4).toContain(
      "grant update (redeemed_at, redeem_key, redeemed_with, voided_at) on authsec.staff_approvals to svc_auth_app",
    );
    // The amount ceiling is the contract's Cents maximum (review fix 8).
    expect(migration4).toContain(`amount_cents between 0 and ${MAX_CENTS}`);
    // Overlapping redemptions lock their rows in one order (review fix 6).
    expect(STAFF_APPROVALS_FOR_UPDATE_SQL).toMatch(/order by a\.id for update of a$/);
    expect(migration4).toContain(
      "for each row execute function authsec.staff_approvals_redeemed_final()",
    );
  });

  it("runs each with its parameters in the transaction, and maps the rows", async () => {
    const id = uuidv7();
    const staffId = uuidv7();
    const refId = uuidv7();
    const at = new Date(NOW);
    const row = {
      id,
      approval_hash: "a".repeat(64),
      staff_id: staffId,
      action: "refund",
      ref_type: "order",
      ref_id: refId,
      amount_cents: 4250,
      expires_at: at,
      redeemed_at: null,
      redeem_key: null,
      redeemed_with: null,
      voided_at: null,
      approver_role: "finance",
    };
    const db = recorder({
      [STAFF_APPROVAL_INSERT_SQL]: [{ expires_at: at }],
      [STAFF_APPROVAL_BY_KEY_SQL]: [row],
      [STAFF_APPROVALS_BY_REDEEM_KEY_SQL]: [{ approval_hash: "a".repeat(64) }],
      [STAFF_LIFT_APPROVALS_VOID_SQL]: [{ id }],
      [STAFF_APPROVALS_FOR_UPDATE_SQL]: [
        row,
        {
          ...row,
          action: "lift_block",
          ref_type: "block",
          amount_cents: null,
          approver_role: null,
          redeemed_at: at,
          redeem_key: "lift:k-0001",
          redeemed_with: 2,
          voided_at: at,
        },
      ],
      [STAFF_APPROVALS_REDEEM_SQL]: [{ id }],
      [STAFF_SOLO_SQL]: [{ solo: 9000 }],
    });
    await postgresPinStore(db.connect).transaction(async (tx) => {
      expect(
        await tx.insertStaffApproval({
          id,
          approvalHash: "a".repeat(64),
          staffId,
          action: "refund",
          refType: "order",
          refId,
          amountCents: 4250,
          idempotencyKey: "approve:k-0001",
          validHours: 24,
        }),
      ).toEqual({ expiresAt: at });
      expect(await tx.staffApprovalByKey(staffId, "approve:k-0001")).toEqual({
        id,
        approvalHash: "a".repeat(64),
        staffId,
        action: "refund",
        refType: "order",
        refId,
        amountCents: 4250,
        expiresAt: at,
        redeemedAt: undefined,
        redeemKey: undefined,
        redeemedWith: undefined,
        voidedAt: undefined,
        approverRole: "finance",
      });
      const rows = await tx.staffApprovalsForUpdate(["a".repeat(64), "c".repeat(64)]);
      expect(rows[1]).toMatchObject({
        action: "lift_block",
        amountCents: undefined,
        approverRole: undefined,
        redeemKey: "lift:k-0001",
        redeemedWith: 2,
        voidedAt: at,
      });
      expect(await tx.staffApprovalHashesByRedeemKey("hold:k-0001", false)).toEqual([
        "a".repeat(64),
      ]);
      expect(await tx.voidLiftApprovals([refId])).toBe(1);
      expect(await tx.redeemStaffApprovals([id], "hold:k-0001", 1)).toBe(1);
      expect(await tx.staffSoloRefundsSince(staffId, 24)).toBe(9000);
    });
    expect(db.queries[0]?.text).toBe("begin transaction read write");
    expect(db.queries.at(-1)?.text).toBe("commit");
    expect(valuesOf(db, STAFF_APPROVAL_INSERT_SQL)).toEqual([
      id,
      "a".repeat(64),
      staffId,
      "refund",
      "order",
      refId,
      4250,
      "approve:k-0001",
      24,
    ]);
    expect(valuesOf(db, STAFF_APPROVAL_BY_KEY_SQL)).toEqual([staffId, "approve:k-0001"]);
    expect(valuesOf(db, STAFF_APPROVALS_BY_REDEEM_KEY_SQL)).toEqual(["hold:k-0001", false]);
    expect(valuesOf(db, STAFF_LIFT_APPROVALS_VOID_SQL)).toEqual([[refId]]);
    expect(valuesOf(db, STAFF_APPROVALS_FOR_UPDATE_SQL)).toEqual([
      ["a".repeat(64), "c".repeat(64)],
    ]);
    expect(valuesOf(db, STAFF_APPROVALS_REDEEM_SQL)).toEqual([[id], "hold:k-0001", 1]);
    expect(valuesOf(db, STAFF_SOLO_SQL)).toEqual([staffId, 24]);
  });

  it("answers no row as undefined, and refuses a row the contract would not accept", async () => {
    const db = recorder();
    await postgresPinStore(db.connect).transaction(async (tx) => {
      // The key taken meanwhile: `on conflict do nothing` returns no row.
      expect(
        await tx.insertStaffApproval({
          id: uuidv7(),
          approvalHash: "a".repeat(64),
          staffId: uuidv7(),
          action: "lift_block",
          refType: "block",
          refId: uuidv7(),
          amountCents: undefined,
          idempotencyKey: "approve:k-0001",
          validHours: 24,
        }),
      ).toBeUndefined();
      expect(await tx.staffApprovalByKey(uuidv7(), "approve:k-0001")).toBeUndefined();
      expect(await tx.staffApprovalHashesByRedeemKey("lift:k-0001", true)).toEqual([]);
      expect(await tx.voidLiftApprovals([uuidv7()])).toBe(0);
      expect(await tx.staffApprovalsForUpdate(["a".repeat(64)])).toEqual([]);
      expect(await tx.redeemStaffApprovals([uuidv7()], "hold:k-0001", 1)).toBe(0);
    });
    expect(valuesOf(db, STAFF_APPROVAL_INSERT_SQL)?.[6]).toBeNull();
    const bad = recorder({ [STAFF_APPROVAL_BY_KEY_SQL]: [{ id: "x", action: "gift" }] });
    await expect(
      postgresPinStore(bad.connect).transaction((tx) =>
        tx.staffApprovalByKey(uuidv7(), "approve:k-0001"),
      ),
    ).rejects.toThrow();
  });
});

const SLICE5_SQL = [
  PHONE_BLOCKS_SQL,
  VENDOR_STAFF_ONE_SQL,
  VENDOR_LINK_BY_KEY_SQL,
  VENDOR_LINK_REKEY_SQL,
  VENDOR_LINKS_VOID_FOR_SQL,
  VENDOR_LINKS_RECENT_SQL,
  VENDOR_LINK_INSERT_SQL,
  VENDOR_LINK_FIND_SQL,
  VENDOR_LINK_FOR_UPDATE_SQL,
  VENDOR_LINK_USE_SQL,
  ACTION_RECORD_BY_KEY_SQL,
  ACTION_RECORD_REKEY_SQL,
  ACTION_RECORD_INSERT_SQL,
  ACTION_RECORD_FOR_UPDATE_SQL,
  ACTION_RECORD_USE_SQL,
  SIGNAL_INSERT_SQL,
  SIGNAL_COUNT_SQL,
  SIGNAL_RETENTION_SQL,
  STEP_UP_INSERT_SQL,
  PHONE_LINKS_VOID_SQL,
  PHONE_RECORDS_VOID_SQL,
  REF_LINKS_VOID_SQL,
  REF_RECORDS_VOID_SQL,
  STAFF_LINKS_VOID_SQL,
  STAFF_RECORDS_VOID_SQL,
];

describe("slice 5's statements (vendor actions and the step-up hour)", () => {
  it("are exactly what infra/db/tests/11_authsec_vendor_actions.sql runs as svc_auth_app", () => {
    for (const sql of SLICE5_SQL) expect(pgtap5).toContain(`$sql$${sql}$sql$`);
  });

  it("0011 holds the contract's actions, the lifetimes, the narrow rights and no coded_lock", () => {
    for (const action of VendorActionKind.options) expect(migration5).toContain(`'${action}'`);
    expect(PAUSE_LINK_MINUTES).toBe(10);
    expect(migration5).toContain("expires_at <= created_at + interval '10 minutes'");
    expect(READY_LINK_HOURS).toBe(12);
    expect(ACTION_RECORD_HOURS).toBe(12);
    expect(migration5).toContain("expires_at <= created_at + interval '12 hours'");
    expect(migration5).toContain(
      "grant update (token_hash, used_at, voided_at) on authsec.vendor_action_links to svc_auth_app",
    );
    expect(migration5).toContain(
      "grant update (button_token_hash, used_at, voided_at) on authsec.action_records to svc_auth_app",
    );
    // Signals: never changed, and removed only once past the longest window that counts them.
    expect(migration5).toContain("revoke update on authsec.command_signals from svc_auth_app");
    expect(SIGNAL_RETENTION_MINUTES).toBe(60);
    expect(migration5).toContain("at < now() - interval '60 minutes'");
    // Records name the staff member they were sent to (§17's voiding).
    expect(migration5).toMatch(
      /create table authsec\.action_records \([^;]*staff_id uuid not null/,
    );
    // The blocks' kinds after 0011 are exactly the contract's BlockKind (D-081 C7).
    const kinds = /add constraint blocks_kind_check check \(kind in \(([^)]*)\)\)/.exec(
      migration5,
    )?.[1];
    const listed = (kinds ?? "").match(/'[a-z_]+'/g)?.map((k) => k.slice(1, -1));
    expect(listed?.sort()).toEqual([...BlockKind.options].sort());
  });

  it("runs each with its parameters in a transaction, and maps the rows", async () => {
    const id = uuidv7();
    const at = new Date(NOW);
    const staffId = uuidv7();
    const vendorId = uuidv7();
    const locationId = uuidv7();
    const orderId = uuidv7();
    const phone = "+14165550167";
    const link = {
      id,
      action: "ready",
      staff_id: staffId,
      vendor_id: vendorId,
      location_id: locationId,
      phone_e164: phone,
      order_id: orderId,
      order_ref: "D4821",
      store_name: "Main St",
      locale: "fr",
      issued_by: "order-booking-service",
      created_at: at,
      expires_at: at,
      used_at: null,
      voided_at: null,
    };
    const record = {
      id,
      phone_e164: phone,
      staff_id: staffId,
      actions: ["accept", "decline"],
      ref_type: null,
      ref_id: null,
      issued_by: "agent-orchestrator",
      created_at: at,
      expires_at: at,
      used_at: at,
      voided_at: null,
    };
    const db = recorder({
      [VENDOR_LINK_FOR_UPDATE_SQL]: [link],
      [VENDOR_LINK_BY_KEY_SQL]: [
        {
          ...link,
          action: "pause",
          order_id: null,
          order_ref: null,
          locale: "en",
          issued_by: "vendor-service",
        },
      ],
      [VENDOR_LINK_INSERT_SQL]: [{ expires_at: at }],
      [VENDOR_LINK_USE_SQL]: [{ id }],
      [VENDOR_LINKS_VOID_FOR_SQL]: [{ id }, { id: uuidv7() }],
      [VENDOR_LINKS_RECENT_SQL]: [{ n: 3 }],
      [STAFF_LINKS_VOID_SQL]: [{ id }],
      [STAFF_RECORDS_VOID_SQL]: [{ id }, { id: uuidv7() }],
      [ACTION_RECORD_FOR_UPDATE_SQL]: [record],
      [SIGNAL_INSERT_SQL]: [{ id }],
      [SIGNAL_COUNT_SQL]: [{ n: 2 }],
      [STEP_UP_INSERT_SQL]: [{ id, until: at }],
      [PHONE_LINKS_VOID_SQL]: [{ id }],
      [REF_RECORDS_VOID_SQL]: [{ id }, { id: uuidv7() }],
      [VENDOR_STAFF_ONE_SQL]: [
        {
          auth_user_id: uuidv7(),
          vendor_id: vendorId,
          staff_id: staffId,
          role: "owner",
          location_ids: [locationId],
        },
      ],
    });
    await postgresVendorStore(db.connect).transaction(async (tx) => {
      expect(await tx.vendorLinkByHashForUpdate("a".repeat(64))).toMatchObject({
        id,
        action: "ready",
        orderId,
        orderRef: "D4821",
        storeName: "Main St",
        locale: "fr",
        usedAt: undefined,
      });
      expect(await tx.vendorLinkByKey("vendor-service", "vendor:k-0001")).toMatchObject({
        action: "pause",
        orderId: undefined,
        orderRef: undefined,
        locale: "en",
      });
      expect(
        await tx.insertVendorLink({
          id,
          tokenHash: "a".repeat(64),
          action: "pause",
          staffId,
          vendorId,
          locationId,
          phoneE164: phone,
          orderId: undefined,
          orderRef: undefined,
          storeName: "Main St",
          locale: "en",
          issuedBy: "vendor-service",
          idempotencyKey: "vendor:k-0001",
          validMinutes: 10,
        }),
      ).toEqual({ expiresAt: at });
      expect(await tx.useVendorLink(id)).toBe(true);
      expect(await tx.voidVendorLinksFor(phone, "pause", undefined, locationId)).toBe(2);
      expect(await tx.countRecentVendorLinks(phone, "ready", orderId, locationId, 60)).toBe(3);
      expect(await tx.voidStaffActions(vendorId, staffId)).toEqual({ links: 1, records: 2 });
      expect(await tx.actionRecordByHashForUpdate("b".repeat(64))).toMatchObject({
        staffId,
        actions: ["accept", "decline"],
        refType: undefined,
        usedAt: at,
      });
      expect(await tx.insertSignal(phone, "plain_decline", "signal:k-0001")).toBe(true);
      expect(await tx.countSignals(phone, "plain_decline", 30)).toBe(2);
      expect(await tx.insertStepUp(phone, 60)).toEqual({ id, until: at });
      expect(await tx.voidPhoneActions(phone)).toEqual({ links: 1, records: 0 });
      expect(await tx.voidRefActions("booking", orderId, at)).toEqual({ links: 0, records: 2 });
      expect(await tx.vendorStaff(vendorId, staffId)).toMatchObject({ role: "owner" });
    });
    expect(db.queries[0]?.text).toBe("begin transaction read write");
    expect(valuesOf(db, VENDOR_LINK_INSERT_SQL)).toEqual([
      id,
      "a".repeat(64),
      "pause",
      staffId,
      vendorId,
      locationId,
      phone,
      null,
      null,
      "Main St",
      "en",
      "vendor-service",
      "vendor:k-0001",
      10,
    ]);
    expect(valuesOf(db, VENDOR_LINKS_VOID_FOR_SQL)).toEqual([phone, "pause", null, locationId]);
    expect(valuesOf(db, SIGNAL_COUNT_SQL)).toEqual([phone, "plain_decline", 30]);
    expect(valuesOf(db, VENDOR_LINKS_RECENT_SQL)).toEqual([
      phone,
      "ready",
      orderId,
      locationId,
      60,
    ]);
    expect(valuesOf(db, STAFF_LINKS_VOID_SQL)).toEqual([vendorId, staffId]);
    expect(valuesOf(db, STAFF_RECORDS_VOID_SQL)).toEqual([staffId]);
    expect(valuesOf(db, STEP_UP_INSERT_SQL)?.slice(1)).toEqual([phone, 60]);
    expect(valuesOf(db, REF_LINKS_VOID_SQL)).toEqual(["booking", orderId, at.toISOString()]);
  });

  it("answers no row as undefined, and refuses a row the contract would not accept", async () => {
    const db = recorder();
    await postgresVendorStore(db.connect).transaction(async (tx) => {
      expect(await tx.vendorLinkByHashForUpdate("a".repeat(64))).toBeUndefined();
      expect(await tx.rekeyVendorLink(uuidv7(), "a".repeat(64))).toBeUndefined();
      expect(await tx.rekeyActionRecord(uuidv7(), "a".repeat(64))).toBeUndefined();
      expect(
        await tx.insertActionRecord({
          id: uuidv7(),
          buttonTokenHash: "a".repeat(64),
          phoneE164: "+14165550167",
          staffId: uuidv7(),
          actions: ["accept"],
          refType: undefined,
          refId: undefined,
          issuedBy: "agent-orchestrator",
          idempotencyKey: "record:k-0001",
          validMinutes: 720,
        }),
      ).toBeUndefined();
      expect(await tx.useActionRecord(uuidv7())).toBe(false);
      expect(await tx.insertSignal("+14165550167", "unknown_ref", "signal:k-0002")).toBe(false);
      expect(await tx.vendorStaff(uuidv7(), uuidv7())).toBeUndefined();
      expect(await tx.voidStaffActions(uuidv7(), uuidv7())).toEqual({ links: 0, records: 0 });
      expect(await tx.activePhoneBlocks("+14165550167")).toEqual([]);
    });
    expect(valuesOf(db, ACTION_RECORD_INSERT_SQL)?.slice(5, 7)).toEqual([null, null]);
    expect(
      await postgresVendorStore(db.connect).findVendorLinkByHash("c".repeat(64)),
    ).toBeUndefined();
    expect(db.queries.some((q) => q.text === VENDOR_LINK_FIND_SQL)).toBe(true);
    const retention = recorder({ [SIGNAL_RETENTION_SQL]: [{ id: uuidv7() }, { id: uuidv7() }] });
    await expect(postgresVendorStore(retention.connect).deleteOldSignals(60, 1000)).resolves.toBe(
      2,
    );
    expect(valuesOf(retention, SIGNAL_RETENTION_SQL)).toEqual([60, 1000]);
    expect(retention.queries[0]?.text).toBe("begin transaction read write");
    const bad = recorder({ [ACTION_RECORD_BY_KEY_SQL]: [{ id: "x", actions: ["refund"] }] });
    await expect(
      postgresVendorStore(bad.connect).transaction((tx) =>
        tx.actionRecordByKey("agent-orchestrator", "record:k-0001"),
      ),
    ).rejects.toThrow();
  });
});

describe("D-090: the link page's display text and the accept signal (migration 0012)", () => {
  it("a stored link whose store name breaks the contract is refused when read, never shown", async () => {
    const row = {
      id: uuidv7(),
      action: "pause",
      staff_id: uuidv7(),
      vendor_id: uuidv7(),
      location_id: uuidv7(),
      phone_e164: "+14165550167",
      order_id: null,
      order_ref: null,
      locale: "en",
      issued_by: "vendor-service",
      created_at: new Date(NOW),
      expires_at: new Date(NOW),
      used_at: null,
      voided_at: null,
    };
    const good = recorder({ [VENDOR_LINK_FIND_SQL]: [{ ...row, store_name: "Main St" }] });
    await expect(
      postgresVendorStore(good.connect).findVendorLinkByHash("c".repeat(64)),
    ).resolves.toMatchObject({ storeName: "Main St" });
    for (const name of ["Main\nSt", "\u202eMain St", "x.evil.ca", "Call 416 555 0101"]) {
      const bad = recorder({ [VENDOR_LINK_FIND_SQL]: [{ ...row, store_name: name }] });
      await expect(
        postgresVendorStore(bad.connect).findVendorLinkByHash("c".repeat(64)),
        name,
      ).rejects.toThrow();
    }
  });

  it("pgTAP 12 runs the changed statements verbatim as svc_auth_app", () => {
    for (const sql of [VENDOR_LINK_INSERT_SQL, VENDOR_LINK_FIND_SQL, SIGNAL_COUNT_SQL]) {
      expect(pgtap12).toContain(`$sql$${sql}$sql$`);
    }
  });

  it("0012 adds the display columns and the contract's signal kinds, accept included", () => {
    expect(VENDOR_LINK_COLUMNS).toMatch(/order_ref, store_name, locale/);
    expect(migration12).toContain("add column store_name text not null");
    // The store name's CHECK refuses what StoreName refuses that a database can say without
    // depending on its locale: control, zero-width and bidi characters, padding, web addresses
    // and phone numbers (the positive letters rule is the contract's).
    for (const part of [
      String.raw`[\x01-\x1f\x7f-\x9f\u200b-\u200d\u2060\ufeff\u202a-\u202e\u2066-\u2069]`,
      "store_name = btrim(store_name)",
      String.raw`store_name !~* '://|www\.'`,
      String.raw`store_name !~ '[A-Za-z0-9]\.[A-Za-z]{2,}'`,
      "char_length(regexp_replace(store_name, '[^0-9]', '', 'g')) < 7",
    ]) {
      expect(migration12).toContain(part);
    }
    expect(migration12).toContain("add column locale text not null check (locale in ('en', 'fr'))");
    const kinds = /add constraint command_signals_kind_check check \(kind in \(([^)]*)\)\)/.exec(
      migration12,
    )?.[1];
    const listed = (kinds ?? "").match(/'[a-z_]+'/g)?.map((k) => k.slice(1, -1));
    expect(listed?.sort()).toEqual([...CommandSignalKind.options].sort());
    // Declines count only after the latest accept (D-090: "in a row").
    expect(SIGNAL_COUNT_SQL).toContain("a.kind = 'accept'");
  });
});

function valuesOf(db: { queries: Recorded[] }, sql: string): readonly unknown[] | undefined {
  return db.queries.find((q) => q.text === sql)?.values;
}

describe("wrong holder PINs (D-106)", () => {
  it("count on a live code and answer the number's 24-hour total; a spent code is an error", async () => {
    const id = uuidv7();
    const db = recorder({
      [HOLDER_PIN_FAIL_SQL]: [{ id }],
      [HOLDER_PIN_FAILURES_SQL]: [{ n: 3 }],
    });
    await postgresPinStore(db.connect).transaction(async (tx) => {
      expect(await tx.holderPinFailures("+14165550199")).toBe(3);
      expect(await tx.holderPinFail(id, "+14165550199")).toBe(3);
    });
    const spent = recorder({ [HOLDER_PIN_FAILURES_SQL]: [{ n: 3 }] });
    await expect(
      postgresPinStore(spent.connect).transaction((tx) => tx.holderPinFail(id, "+14165550199")),
    ).rejects.toThrow("no challenge to count");
  });
});
