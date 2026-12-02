import { authSecurityMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { verifyApplicantSession, verifyStaffSession, verifyVendorSession } from "../src/sessions";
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
const applicant = (deps: TestDeps, jwt: string) => verifyApplicantSession(deps, { jwt });
const staff = (deps: TestDeps, jwt: string) => verifyStaffSession(deps, { jwt });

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
      await expect(verifyStaffSession(w.deps, input)).rejects.toMatchObject(invalid);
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

  it("refuses a sign-in listing two vendors [CONFIRM: staff at two vendors]", async () => {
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
