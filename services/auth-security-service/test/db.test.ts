import { describe, expect, it } from "vitest";

import {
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
} from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap from "../../../infra/db/tests/06_authsec_queries.sql?raw";
import pgtap1b from "../../../infra/db/tests/07_authsec_slice1b.sql?raw";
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
});
