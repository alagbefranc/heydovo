import { authSecurityMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import {
  removeIdleStaffSessions,
  STAFF_IDLE_MINUTES,
  STAFF_RETENTION_BATCH,
  verifyApplicantSession,
  verifyStaffSession,
  verifyVendorSession,
} from "../src/sessions";
import { vendorStatusFromCache } from "../src/sources";
import { claimsFor, NOW_S, signEs256, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";

const forbidden = { code: "FORBIDDEN", status: 403 };
const twoFactor = { code: "TWO_FACTOR_REQUIRED", status: 403 };
const invalid = { code: "SESSION_INVALID", status: 401 };
const cid = "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";

/** A world with one staff member, one vendor staff member and one applicant. */
async function world() {
  const vendorId = uuidv7();
  const deps = await testDeps({ statuses: { [vendorId]: "approved" } });
  const staffUser = crypto.randomUUID();
  const vendorUser = crypto.randomUUID();
  const applicantUser = crypto.randomUUID();
  const staffId = uuidv7();
  const locationId = uuidv7();
  deps.store.staff.push({
    authUserId: staffUser,
    role: "support",
    email: "support.person@heydovo.test",
  });
  deps.store.vendorStaff.push({
    authUserId: vendorUser,
    vendorId,
    staffId,
    role: "manager",
    locationIds: [locationId],
  });
  const sign = (user: string, overrides: Record<string, unknown> = {}) =>
    signEs256(deps.key, claimsFor(user, overrides));
  const staffJwt = await sign(staffUser, { email: "claimed.in.token@example.com" });
  const vendorJwt = await sign(vendorUser, {
    app_metadata: { provider: "email", vendor_ids: [vendorId], vendor_role: "manager" },
  });
  const applicantJwt = await sign(applicantUser, { email: "applicant@example.com" });
  return {
    deps,
    vendorId,
    staffId,
    locationId,
    staffUser,
    vendorUser,
    applicantUser,
    sign,
    staffJwt,
    vendorJwt,
    applicantJwt,
  };
}

const vendor = (deps: TestDeps, jwt: string) => verifyVendorSession(deps, { jwt }, cid);
const applicant = (deps: TestDeps, jwt: string) => verifyApplicantSession(deps, { jwt }, cid);
const staff = (deps: TestDeps, jwt: string) => verifyStaffSession(deps, { jwt }, cid);

describe("verifyStaffSession", () => {
  it("refuses (FORBIDDEN) a staff record whose email the contract would not accept, and says why in the log", async () => {
    const w = await world();
    w.deps.store.staff[0] = { authUserId: w.staffUser, role: "support", email: "not an email" };
    const attempt = staff(w.deps, w.staffJwt);
    await expect(attempt).rejects.toMatchObject(forbidden);
    await attempt.catch((error: unknown) => {
      expect(error).toMatchObject({ internalReason: "staff record email fails the contract" });
    });
  });

  it("returns the role and the email from the staff record, never from the token (D-080)", async () => {
    const w = await world();
    const out = await staff(w.deps, w.staffJwt);
    expect(out).toEqual({
      twoFactorAt: new Date((NOW_S - 120) * 1000).toISOString(),
      staffId: w.staffUser,
      role: "support",
      email: "support.person@heydovo.test",
    });
    expect(authSecurityMethods.verifyStaffSession.output.safeParse(out).success).toBe(true);
  });

  it("refuses a sign-in with no staff record", async () => {
    const w = await world();
    await expect(staff(w.deps, await w.sign(crypto.randomUUID()))).rejects.toMatchObject(forbidden);
  });

  it("refuses a vendor session and an applicant session", async () => {
    const w = await world();
    await expect(staff(w.deps, w.vendorJwt)).rejects.toMatchObject(forbidden);
    await expect(staff(w.deps, w.applicantJwt)).rejects.toMatchObject(forbidden);
  });

  it("ignores a role claimed in user_metadata", async () => {
    const w = await world();
    const jwt = await w.sign(w.applicantUser, {
      user_metadata: { role: "owner", staff_role: "owner" },
    });
    await expect(staff(w.deps, jwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a staff record that also carries vendor membership (never both kinds)", async () => {
    const w = await world();
    const vendorId = uuidv7();
    const both = await w.sign(w.staffUser, {
      app_metadata: { vendor_ids: [vendorId], vendor_role: "owner" },
    });
    await expect(staff(w.deps, both)).rejects.toMatchObject(forbidden);
    w.deps.store.vendorStaff.push({
      authUserId: w.staffUser,
      vendorId,
      staffId: uuidv7(),
      role: "owner",
      locationIds: [],
    });
    await expect(staff(w.deps, w.staffJwt)).rejects.toMatchObject(forbidden);
  });
});

describe("two-factor (AAL2) on every session check", () => {
  it("refuses aal1, a missing aal, and an AAL2 session without a TOTP entry", async () => {
    const w = await world();
    for (const overrides of [
      { aal: "aal1" },
      { aal: undefined },
      { amr: [{ method: "password", timestamp: NOW_S - 60 }] },
      { amr: [{ method: "mfa/phone", timestamp: NOW_S - 60 }] },
      { amr: undefined },
    ]) {
      for (const user of [w.staffUser, w.vendorUser, w.applicantUser]) {
        const jwt = await w.sign(user, {
          ...(user === w.vendorUser
            ? { app_metadata: { vendor_ids: [w.vendorId], vendor_role: "manager" } }
            : {}),
          ...overrides,
        });
        await expect(staff(w.deps, jwt)).rejects.toMatchObject(twoFactor);
        await expect(vendor(w.deps, jwt)).rejects.toMatchObject(twoFactor);
        await expect(applicant(w.deps, jwt)).rejects.toMatchObject(twoFactor);
      }
    }
  });

  it("takes twoFactorAt from the newest TOTP entry", async () => {
    const w = await world();
    const jwt = await w.sign(w.staffUser, {
      amr: [
        { method: "password", timestamp: NOW_S - 10 },
        { method: "totp", timestamp: NOW_S - 900 },
        { method: "totp", timestamp: NOW_S - 30 },
      ],
    });
    expect((await staff(w.deps, jwt)).twoFactorAt).toBe(
      new Date((NOW_S - 30) * 1000).toISOString(),
    );
  });

  it("refuses a TOTP time in the future", async () => {
    const w = await world();
    const jwt = await w.sign(w.staffUser, { amr: [{ method: "totp", timestamp: NOW_S + 600 }] });
    await expect(staff(w.deps, jwt)).rejects.toMatchObject(invalid);
  });

  it("refuses a malformed session input as SESSION_INVALID", async () => {
    const w = await world();
    for (const input of [{}, { jwt: "nope" }, { jwt: w.staffJwt, extra: 1 }, null, "jwt"]) {
      await expect(verifyStaffSession(w.deps, input, cid)).rejects.toMatchObject(invalid);
    }
  });
});

describe("verifyVendorSession", () => {
  it("returns membership from app_metadata and the index, and the status from vendor-service", async () => {
    const w = await world();
    const out = await vendor(w.deps, w.vendorJwt);
    expect(out).toEqual({
      twoFactorAt: new Date((NOW_S - 120) * 1000).toISOString(),
      authUserId: w.vendorUser,
      staffId: w.staffId,
      vendorId: w.vendorId,
      role: "manager",
      vendorStatus: "approved",
      locationIds: [w.locationId],
    });
    expect(authSecurityMethods.verifyVendorSession.output.safeParse(out).success).toBe(true);
  });

  it("passes on a status that is not approved: the gateway decides per route (D-023, D-047)", async () => {
    const w = await world();
    for (const status of ["applied", "paused", "closed"] as const) {
      const vendorId = uuidv7();
      const deps = { ...w.deps, vendorStatuses: { get: () => Promise.resolve(status) } };
      deps.store.vendorStaff.push({
        authUserId: w.vendorUser,
        vendorId,
        staffId: uuidv7(),
        role: "owner",
        locationIds: [],
      });
      const jwt = await w.sign(w.vendorUser, {
        app_metadata: { vendor_ids: [vendorId], vendor_role: "owner" },
      });
      expect((await vendor(deps, jwt)).vendorStatus).toBe(status);
    }
  });

  it("never takes a status from the token", async () => {
    const w = await world();
    const jwt = await w.sign(w.vendorUser, {
      app_metadata: {
        vendor_ids: [w.vendorId],
        vendor_role: "manager",
        vendor_status: "closed",
      },
    });
    expect((await vendor(w.deps, jwt)).vendorStatus).toBe("approved");
  });

  it("fails closed (UNAVAILABLE) when vendor-service cannot give the status", async () => {
    const w = await world();
    const deps = { ...w.deps, vendorStatuses: { get: () => Promise.resolve(undefined) } };
    await expect(vendor(deps, w.vendorJwt)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("ignores vendor membership claimed in user_metadata", async () => {
    const w = await world();
    const jwt = await w.sign(w.applicantUser, {
      user_metadata: { vendor_ids: [w.vendorId], vendor_role: "owner" },
    });
    await expect(vendor(w.deps, jwt)).rejects.toMatchObject(forbidden);
    // And the vendor's own token gains nothing from user_metadata either.
    const otherVendor = uuidv7();
    const widened = await w.sign(w.vendorUser, {
      app_metadata: { vendor_ids: [w.vendorId], vendor_role: "manager" },
      user_metadata: { vendor_ids: [otherVendor], vendor_role: "owner" },
    });
    const out = await vendor(w.deps, widened);
    expect(out).toMatchObject({ vendorId: w.vendorId, role: "manager" });
  });

  it("refuses app_metadata without a matching index row (vendor, role, or none at all)", async () => {
    const w = await world();
    for (const appMetadata of [
      { vendor_ids: [uuidv7()], vendor_role: "manager" },
      { vendor_ids: [w.vendorId], vendor_role: "owner" },
      { vendor_ids: [w.vendorId] },
      { vendor_role: "manager" },
      { vendor_ids: [], vendor_role: "manager" },
      { vendor_ids: "not-a-list", vendor_role: "manager" },
      { vendor_ids: [w.vendorId], vendor_role: "admin" },
    ]) {
      const jwt = await w.sign(w.vendorUser, { app_metadata: appMetadata });
      await expect(vendor(w.deps, jwt)).rejects.toMatchObject(forbidden);
    }
  });

  it("refuses an index row without the app_metadata membership", async () => {
    const w = await world();
    const jwt = await w.sign(w.vendorUser);
    await expect(vendor(w.deps, jwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a sign-in listing two vendors without a selector", async () => {
    const w = await world();
    const second = uuidv7();
    w.deps.store.vendorStaff.push({
      authUserId: w.vendorUser,
      vendorId: second,
      staffId: uuidv7(),
      role: "manager",
      locationIds: [],
    });
    const jwt = await w.sign(w.vendorUser, {
      app_metadata: { vendor_ids: [w.vendorId, second], vendor_role: "manager" },
    });
    await expect(vendor(w.deps, jwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a staff session and an applicant session", async () => {
    const w = await world();
    await expect(vendor(w.deps, w.staffJwt)).rejects.toMatchObject(forbidden);
    await expect(vendor(w.deps, w.applicantJwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a staff record dressed up with vendor membership", async () => {
    const w = await world();
    w.deps.store.vendorStaff.push({
      authUserId: w.staffUser,
      vendorId: w.vendorId,
      staffId: uuidv7(),
      role: "owner",
      locationIds: [],
    });
    const jwt = await w.sign(w.staffUser, {
      app_metadata: { vendor_ids: [w.vendorId], vendor_role: "owner" },
    });
    await expect(vendor(w.deps, jwt)).rejects.toMatchObject(forbidden);
  });
});

describe("verifyApplicantSession", () => {
  it("treats an empty vendor_ids and a missing or empty vendor_role as no membership", async () => {
    const w = await world();
    for (const appMetadata of [
      { provider: "email", vendor_ids: [] },
      { vendor_ids: [], vendor_role: "" },
      { vendor_ids: [], vendor_role: null },
      { vendor_role: "" },
    ]) {
      const jwt = await w.sign(w.applicantUser, { app_metadata: appMetadata });
      await expect(applicant(w.deps, jwt)).resolves.toMatchObject({ authUserId: w.applicantUser });
      // Still no vendor session.
      await expect(vendor(w.deps, jwt)).rejects.toMatchObject(forbidden);
    }
  });

  it("accepts an AAL2 sign-in with an email and no membership or staff record", async () => {
    const w = await world();
    const out = await applicant(w.deps, w.applicantJwt);
    expect(out).toEqual({
      authUserId: w.applicantUser,
      email: "applicant@example.com",
      twoFactorAt: new Date((NOW_S - 120) * 1000).toISOString(),
    });
    expect(authSecurityMethods.verifyApplicantSession.output.safeParse(out).success).toBe(true);
  });

  it("refuses an applicant with vendor membership: that is a vendor session (D-023, D-080)", async () => {
    const w = await world();
    await expect(applicant(w.deps, w.vendorJwt)).rejects.toMatchObject(forbidden);
    const claimedOnly = await w.sign(w.applicantUser, {
      app_metadata: { vendor_ids: [uuidv7()], vendor_role: "owner" },
    });
    await expect(applicant(w.deps, claimedOnly)).rejects.toMatchObject(forbidden);
    const malformedClaim = await w.sign(w.applicantUser, { app_metadata: { vendor_ids: "x" } });
    await expect(applicant(w.deps, malformedClaim)).rejects.toMatchObject(forbidden);
    w.deps.store.vendorStaff.push({
      authUserId: w.applicantUser,
      vendorId: uuidv7(),
      staffId: uuidv7(),
      role: "owner",
      locationIds: [],
    });
    await expect(applicant(w.deps, w.applicantJwt)).rejects.toMatchObject(forbidden);
  });

  it("keeps the applicant's session between apply and the token's refresh (D-197)", async () => {
    // The application's own owner row arrives (vendor-service's event) while the person's token
    // still carries no membership: the applicant routes keep working for that one pending store.
    const w = await world();
    const mine = uuidv7();
    const statuses = new Map<string, "applied" | "under_review" | "approved" | "rejected">([
      [mine, "applied"],
    ]);
    const deps = {
      ...w.deps,
      vendorStatuses: { get: (id: string) => Promise.resolve(statuses.get(id)) },
    };
    deps.store.vendorStaff.push({
      authUserId: w.applicantUser,
      vendorId: mine,
      staffId: uuidv7(),
      role: "owner",
      locationIds: [],
    });
    await expect(applicant(deps, w.applicantJwt)).resolves.toMatchObject({
      authUserId: w.applicantUser,
    });
    statuses.set(mine, "under_review");
    await expect(applicant(deps, w.applicantJwt)).resolves.toMatchObject({
      authUserId: w.applicantUser,
    });
    // Approved, rejected or unknown: no longer an application, so not an applicant.
    for (const status of ["approved", "rejected", undefined] as const) {
      if (status === undefined) statuses.delete(mine);
      else statuses.set(mine, status);
      await expect(applicant(deps, w.applicantJwt)).rejects.toMatchObject(forbidden);
    }
    statuses.set(mine, "applied");
    // A row anywhere else (another store, or a role but owner) still refuses.
    const other = uuidv7();
    statuses.set(other, "applied");
    deps.store.vendorStaff.push({
      authUserId: w.applicantUser,
      vendorId: other,
      staffId: uuidv7(),
      role: "manager",
      locationIds: [],
    });
    await expect(applicant(deps, w.applicantJwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a staff session", async () => {
    const w = await world();
    await expect(applicant(w.deps, w.staffJwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a session without a usable email", async () => {
    const w = await world();
    for (const email of [undefined, "", "not-an-email"]) {
      const jwt = await w.sign(w.applicantUser, { email });
      await expect(applicant(w.deps, jwt)).rejects.toMatchObject(forbidden);
    }
  });

  it("ignores user_metadata entirely (an email or flags there change nothing)", async () => {
    const w = await world();
    const jwt = await w.sign(w.applicantUser, {
      email: undefined,
      user_metadata: { email: "other@example.com", email_verified: true },
    });
    await expect(applicant(w.deps, jwt)).rejects.toMatchObject(forbidden);
  });
});

describe("the live-session check in every session check (D-083 item 3, D-084 item 1)", () => {
  const unavailable = { code: "UNAVAILABLE", status: 503 };

  it("asks Supabase with the person's token, sub and session id, after the local checks pass", async () => {
    const w = await world();
    const sessionId = crypto.randomUUID();
    const jwt = await w.sign(w.staffUser, { session_id: sessionId });
    await staff(w.deps, jwt);
    expect(w.deps.liveSessions.calls).toEqual([{ jwt, sub: w.staffUser, sessionId }]);
    await vendor(w.deps, w.vendorJwt);
    await applicant(w.deps, w.applicantJwt);
    expect(w.deps.liveSessions.calls).toHaveLength(3);
  });

  it("never asks Supabase about a token a local check refuses", async () => {
    const w = await world();
    for (const overrides of [
      { aal: "aal1" },
      { amr: [{ method: "password", timestamp: NOW_S - 60 }] },
      { exp: NOW_S - 120, iat: NOW_S - 600 },
    ]) {
      const jwt = await w.sign(w.staffUser, overrides);
      await expect(staff(w.deps, jwt)).rejects.toBeDefined();
    }
    await expect(staff(w.deps, `${w.staffJwt}x`)).rejects.toMatchObject(invalid);
    expect(w.deps.liveSessions.calls).toEqual([]);
  });

  it("refuses a token without a session_id, or with one that is not a UUID, without asking", async () => {
    const w = await world();
    for (const sessionId of [undefined, "", "not-a-uuid", 42]) {
      for (const user of [w.staffUser, w.applicantUser]) {
        const jwt = await w.sign(user, { session_id: sessionId });
        await expect(staff(w.deps, jwt)).rejects.toMatchObject(invalid);
        await expect(applicant(w.deps, jwt)).rejects.toMatchObject(invalid);
      }
      const vendorJwt = await w.sign(w.vendorUser, {
        session_id: sessionId,
        app_metadata: { vendor_ids: [w.vendorId], vendor_role: "manager" },
      });
      await expect(vendor(w.deps, vendorJwt)).rejects.toMatchObject(invalid);
    }
    expect(w.deps.liveSessions.calls).toEqual([]);
  });

  it("refuses every kind with SESSION_INVALID when Supabase says the session is gone", async () => {
    const w = await world();
    w.deps.liveSessions.answer = "SESSION_INVALID";
    await expect(staff(w.deps, w.staffJwt)).rejects.toMatchObject(invalid);
    await expect(vendor(w.deps, w.vendorJwt)).rejects.toMatchObject(invalid);
    await expect(applicant(w.deps, w.applicantJwt)).rejects.toMatchObject(invalid);
  });

  it("refuses every kind with UNAVAILABLE when Supabase cannot answer (fail closed)", async () => {
    const w = await world();
    w.deps.liveSessions.answer = "UNAVAILABLE";
    await expect(staff(w.deps, w.staffJwt)).rejects.toMatchObject(unavailable);
    await expect(vendor(w.deps, w.vendorJwt)).rejects.toMatchObject(unavailable);
    await expect(applicant(w.deps, w.applicantJwt)).rejects.toMatchObject(unavailable);
  });

  it("records no staff activity for a session Supabase refuses", async () => {
    const w = await world();
    w.deps.liveSessions.answer = "SESSION_INVALID";
    await expect(staff(w.deps, w.staffJwt)).rejects.toMatchObject(invalid);
    expect(w.deps.store.staffSeen.size).toBe(0);
  });
});

describe("the staff idle limit (D-084 item 3)", () => {
  const MINUTE = 60_000;

  /** A staff token for one session, re-signed at the clock's current time (as a refresh would). */
  function staffSession(w: Awaited<ReturnType<typeof world>>, totpAgoS = 120) {
    const sessionId = crypto.randomUUID();
    const totpAt = Math.floor(w.deps.clock.now() / 1000) - totpAgoS;
    const token = async () => {
      const nowS = Math.floor(w.deps.clock.now() / 1000);
      return w.sign(w.staffUser, {
        session_id: sessionId,
        iat: nowS - 10,
        exp: nowS + 3000,
        amr: [{ method: "totp", timestamp: totpAt }],
      });
    };
    return { sessionId, token };
  }

  it("is 30 minutes, a constant (no platform setting holds it)", () => {
    expect(STAFF_IDLE_MINUTES).toBe(30);
  });

  it("records a session on first sight and keeps it alive while it is used", async () => {
    const w = await world();
    const s = staffSession(w);
    await staff(w.deps, await s.token());
    expect(w.deps.store.staffSeen.get(s.sessionId)).toEqual({
      authUserId: w.staffUser,
      lastSeenAt: w.deps.clock.now(),
    });
    for (let i = 0; i < 4; i++) {
      w.deps.clock.advance(29 * MINUTE);
      await expect(staff(w.deps, await s.token())).resolves.toMatchObject({
        staffId: w.staffUser,
      });
    }
    expect(w.deps.store.staffSeen.get(s.sessionId)?.lastSeenAt).toBe(w.deps.clock.now());
  });

  it("refuses (SESSION_INVALID) a session idle more than 30 minutes, and keeps refusing it", async () => {
    const w = await world();
    const s = staffSession(w);
    await staff(w.deps, await s.token());
    w.deps.clock.advance(30 * MINUTE + 1);
    await expect(staff(w.deps, await s.token())).rejects.toMatchObject(invalid);
    const seen = w.deps.store.staffSeen.get(s.sessionId)?.lastSeenAt;
    w.deps.clock.advance(MINUTE);
    await expect(staff(w.deps, await s.token())).rejects.toMatchObject(invalid);
    // A refusal never refreshes the record.
    expect(w.deps.store.staffSeen.get(s.sessionId)?.lastSeenAt).toBe(seen);
  });

  it("accepts a re-authentication: a 2FA newer than the last-seen time counts as activity", async () => {
    const w = await world();
    const s = staffSession(w);
    await staff(w.deps, await s.token());
    w.deps.clock.advance(45 * MINUTE);
    await expect(staff(w.deps, await s.token())).rejects.toMatchObject(invalid);
    // The person passes TOTP again on the same session.
    const nowS = Math.floor(w.deps.clock.now() / 1000);
    const again = await w.sign(w.staffUser, {
      session_id: s.sessionId,
      iat: nowS - 10,
      exp: nowS + 3000,
      amr: [{ method: "totp", timestamp: nowS - 5 }],
    });
    await expect(staff(w.deps, again)).resolves.toMatchObject({ staffId: w.staffUser });
    expect(w.deps.store.staffSeen.get(s.sessionId)?.lastSeenAt).toBe(w.deps.clock.now());
  });

  it("gives the same answer whether or not retention removed the row", async () => {
    const w = await world();
    const s = staffSession(w);
    await staff(w.deps, await s.token());
    w.deps.clock.advance(31 * MINUTE);
    const kept = await staff(w.deps, await s.token()).catch((error: unknown) => error);
    await removeIdleStaffSessions(w.deps.store);
    expect(w.deps.store.staffSeen.has(s.sessionId)).toBe(false);
    const removed = await staff(w.deps, await s.token()).catch((error: unknown) => error);
    expect(kept).toMatchObject(invalid);
    expect(removed).toMatchObject(invalid);
  });

  it("applies to listBlocks too, which checks the staff session the same way", async () => {
    const w = await world();
    const s = staffSession(w);
    await staff(w.deps, await s.token());
    w.deps.clock.advance(31 * MINUTE);
    const { listBlocks } = await import("../src/blocks");
    await expect(
      listBlocks(
        w.deps,
        { staffJwt: await s.token(), subject: { type: "user", userId: uuidv7() } },
        cid,
      ),
    ).rejects.toMatchObject(invalid);
  });

  it("refuses a session first seen more than 30 minutes after its sign-in (idle since then)", async () => {
    const w = await world();
    const s = staffSession(w, 31 * 60);
    await expect(staff(w.deps, await s.token())).rejects.toMatchObject(invalid);
    expect(w.deps.store.staffSeen.has(s.sessionId)).toBe(false);
  });

  it("refuses a session whose record belongs to another sign-in", async () => {
    const w = await world();
    const s = staffSession(w);
    w.deps.store.staffSeen.set(s.sessionId, {
      authUserId: crypto.randomUUID(),
      lastSeenAt: w.deps.clock.now(),
    });
    await expect(staff(w.deps, await s.token())).rejects.toMatchObject(invalid);
  });

  it("records nothing for a sign-in refused for another reason", async () => {
    const w = await world();
    const outsider = await w.sign(crypto.randomUUID());
    await expect(staff(w.deps, outsider)).rejects.toMatchObject(forbidden);
    await expect(staff(w.deps, w.vendorJwt)).rejects.toMatchObject(forbidden);
    expect(w.deps.store.staffSeen.size).toBe(0);
  });

  it("is not applied to vendor or applicant sessions", async () => {
    const w = await world();
    await vendor(w.deps, w.vendorJwt);
    await applicant(w.deps, w.applicantJwt);
    expect(w.deps.store.staffSeen.size).toBe(0);
  });

  it("retention removes only idle sessions, and a removed session stays refused", async () => {
    const w = await world();
    const idle = staffSession(w);
    await staff(w.deps, await idle.token());
    w.deps.clock.advance(20 * MINUTE);
    const active = staffSession(w);
    await staff(w.deps, await active.token());
    w.deps.clock.advance(11 * MINUTE);
    expect(await removeIdleStaffSessions(w.deps.store)).toBe(1);
    expect([...w.deps.store.staffSeen.keys()]).toEqual([active.sessionId]);
    await expect(staff(w.deps, await idle.token())).rejects.toMatchObject(invalid);
    await expect(staff(w.deps, await active.token())).resolves.toBeDefined();
  });

  it("retention works in batches until fewer than a batch are left", async () => {
    const w = await world();
    const sizes: number[] = [];
    let left = STAFF_RETENTION_BATCH * 2 + 5;
    const store = {
      ...w.deps.store,
      deleteIdleStaffSessions: (minutes: number, limit: number) => {
        expect(minutes).toBe(STAFF_IDLE_MINUTES);
        const n = Math.min(limit, left);
        left -= n;
        sizes.push(n);
        return Promise.resolve(n);
      },
    };
    expect(await removeIdleStaffSessions(store)).toBe(STAFF_RETENTION_BATCH * 2 + 5);
    expect(sizes).toEqual([STAFF_RETENTION_BATCH, STAFF_RETENTION_BATCH, 5]);
  });
});

describe("the vendor selector (D-083 item 2, D-084 item 2)", () => {
  /** One person: owner at vendor A, staff at vendor B; app_metadata lists both. */
  async function twoVendors() {
    const w = await world();
    const a = uuidv7();
    const b = uuidv7();
    const person = crypto.randomUUID();
    const staffA = uuidv7();
    const staffB = uuidv7();
    const locationB = uuidv7();
    w.deps.store.vendorStaff.push(
      { authUserId: person, vendorId: a, staffId: staffA, role: "owner", locationIds: [] },
      { authUserId: person, vendorId: b, staffId: staffB, role: "staff", locationIds: [locationB] },
    );
    const statuses = new Map<string, "approved" | "paused">([
      [a, "approved"],
      [b, "paused"],
    ]);
    const deps = {
      ...w.deps,
      vendorStatuses: { get: (id: string) => Promise.resolve(statuses.get(id)) },
    };
    const jwt = await w.sign(person, {
      app_metadata: { vendor_ids: [a, b], vendor_role: "owner" },
    });
    return { w, deps, a, b, person, staffA, staffB, locationB, jwt };
  }

  const select = (deps: TestDeps, jwt: string, vendorId: unknown) =>
    verifyVendorSession(deps, { jwt, vendorId }, cid);

  it("gives the selected vendor, with the role, staff id and locations from vendor_staff_index", async () => {
    const t = await twoVendors();
    expect(await select(t.deps, t.jwt, t.a)).toMatchObject({
      vendorId: t.a,
      role: "owner",
      staffId: t.staffA,
      vendorStatus: "approved",
    });
    const atB = await select(t.deps, t.jwt, t.b);
    expect(atB).toMatchObject({
      authUserId: t.person,
      vendorId: t.b,
      role: "staff",
      staffId: t.staffB,
      vendorStatus: "paused",
      locationIds: [t.locationB],
    });
    expect(authSecurityMethods.verifyVendorSession.output.safeParse(atB).success).toBe(true);
  });

  it("still refuses two vendors without a selector", async () => {
    const t = await twoVendors();
    await expect(vendor(t.deps, t.jwt)).rejects.toMatchObject(forbidden);
  });

  it("refuses a vendor not in app_metadata, even with an index row (one bad event grants nothing)", async () => {
    const t = await twoVendors();
    const c = uuidv7();
    t.w.deps.store.vendorStaff.push({
      authUserId: t.person,
      vendorId: c,
      staffId: uuidv7(),
      role: "owner",
      locationIds: [],
    });
    await expect(select(t.deps, t.jwt, c)).rejects.toMatchObject(forbidden);
  });

  it("refuses a vendor in app_metadata with no index row", async () => {
    const t = await twoVendors();
    const c = uuidv7();
    const jwt = await t.w.sign(t.person, {
      app_metadata: { vendor_ids: [t.a, c], vendor_role: "owner" },
    });
    await expect(select(t.deps, jwt, c)).rejects.toMatchObject(forbidden);
  });

  it("needs a vendor_role claim, and a valid one, though the role comes from the index", async () => {
    const t = await twoVendors();
    for (const appMetadata of [
      { vendor_ids: [t.a, t.b] },
      { vendor_ids: [t.a, t.b], vendor_role: "" },
      { vendor_ids: [t.a, t.b], vendor_role: "admin" },
    ]) {
      const jwt = await t.w.sign(t.person, { app_metadata: appMetadata });
      await expect(select(t.deps, jwt, t.b)).rejects.toMatchObject(forbidden);
    }
  });

  it("refuses a staff record and an applicant, selector or not", async () => {
    const t = await twoVendors();
    await expect(select(t.deps, t.w.staffJwt, t.w.vendorId)).rejects.toMatchObject(forbidden);
    await expect(select(t.deps, t.w.applicantJwt, t.w.vendorId)).rejects.toMatchObject(forbidden);
  });

  it("refuses a malformed selector as VALIDATION_FAILED, before asking Supabase", async () => {
    const t = await twoVendors();
    for (const bad of ["not-a-uuid", null, 42, ""]) {
      await expect(select(t.deps, t.jwt, bad)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        status: 400,
      });
    }
    await expect(
      verifyVendorSession(t.deps, { jwt: t.jwt, vendorId: t.a, role: "owner" }, cid),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // A bad token is still SESSION_INVALID, selector or not.
    for (const input of [{ jwt: "nope", vendorId: t.a }, { vendorId: t.a }, null]) {
      await expect(verifyVendorSession(t.deps, input, cid)).rejects.toMatchObject(invalid);
    }
    expect(t.w.deps.liveSessions.calls).toEqual([]);
  });

  it("works with a selector for a one-vendor person too", async () => {
    const w = await world();
    expect(
      await verifyVendorSession(w.deps, { jwt: w.vendorJwt, vendorId: w.vendorId }, cid),
    ).toMatchObject({ vendorId: w.vendorId, role: "manager" });
  });

  it("is UNAVAILABLE when the selected vendor's status is not known", async () => {
    const t = await twoVendors();
    const deps = { ...t.deps, vendorStatuses: { get: () => Promise.resolve(undefined) } };
    await expect(select(deps, t.jwt, t.b)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});

describe("the vendor status cache as the status source (D-083 item 1, D-084 item 5)", () => {
  it("reads the status from vendor_status_cache, and a vendor not in it is UNAVAILABLE", async () => {
    const w = await world();
    const deps = { ...w.deps, vendorStatuses: vendorStatusFromCache(w.deps.store) };
    await expect(vendor(deps, w.vendorJwt)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    w.deps.store.vendorStatusCache.set(w.vendorId, "applied");
    expect((await vendor(deps, w.vendorJwt)).vendorStatus).toBe("applied");
    w.deps.store.vendorStatusCache.set(w.vendorId, "closed");
    expect((await vendor(deps, w.vendorJwt)).vendorStatus).toBe("closed");
  });
});
