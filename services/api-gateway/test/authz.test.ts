import { LinkPurpose, StaffRole, VendorStaffRole, VendorStatus } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  bodyFor,
  errorOf,
  isoAt,
  makeWorld,
  MINUTE,
  ORDER_A,
  routeOf,
  routesBy,
  STAFF_ID,
  TURNSTILE_OK,
  TURNSTILE_VENDOR,
  USER_A,
  VENDOR_A,
  VENDOR_B,
} from "./helpers";
import { BINDINGS, ROUTES } from "../src/routes";
import type { Route } from "../src/routes";

/**
 * The access matrix (docs/AUTH.md §7, §8; services/api-gateway/CLAUDE.md): every web route, every
 * proof it could be shown, allowed and refused. A refused request never reaches the route's service.
 */

const linkRoutes = routesBy((route) => route.web.proof.kind === "link");
const vendorRoutes = routesBy((route) => route.web.proof.kind === "vendor_session");
const staffRoutes = routesBy((route) => route.web.proof.kind === "staff_session");
const applicantRoutes = routesBy((route) => route.web.proof.kind === "applicant_session");

const proofOf = <K extends Route["web"]["proof"]["kind"]>(route: Route, kind: K) => {
  const proof = route.web.proof;
  if (proof.kind !== kind) throw new Error(`${route.id} is not a ${kind} route`);
  return proof as Extract<Route["web"]["proof"], { kind: K }>;
};

/** The calls that reached the route's own method (not the proof checks). */
const reached = (world: Awaited<ReturnType<typeof makeWorld>>, route: Route) =>
  world
    .serviceCalls()
    .filter((call) => call.service === route.service && call.method === route.name);

describe("link routes: purposes (D-021)", () => {
  it("covers the expected routes", () => {
    expect(linkRoutes.length).toBeGreaterThan(10);
  });

  for (const route of linkRoutes) {
    const proof = proofOf(route, "link");
    for (const purpose of LinkPurpose.options) {
      const allowed = proof.purposes.includes(purpose);
      it(`${route.id} ${allowed ? "accepts" : "refuses"} a ${purpose} link`, async () => {
        const world = await makeWorld();
        const response = await world.send(route, { purpose });
        if (allowed) {
          expect(response.status).toBe(200);
          if (route.id !== "auth-security-service.resolveLink") {
            expect(reached(world, route)).toHaveLength(1);
          }
        } else {
          expect(response.status).toBe(404);
          expect((await errorOf(response)).code).toBe("LINK_INVALID");
          expect(reached(world, route)).toHaveLength(0);
        }
      });
    }
  }

  it("refuses a request without a link token, or with a malformed one, without asking auth-security", async () => {
    const world = await makeWorld();
    const route = routeOf("wallet-payments-service.getCheckoutUrl");
    for (const token of [undefined, "short", "x".repeat(44), `${"A".repeat(42)}!`]) {
      const headers: Record<string, string> = { "x-turnstile-token": TURNSTILE_OK };
      if (token !== undefined) headers["x-link-token"] = token;
      const response = await world.post(route, bodyFor(route), headers);
      expect(response.status).toBe(404);
      expect((await errorOf(response)).code).toBe("LINK_INVALID");
    }
    expect(world.calls()).toHaveLength(0);
  });

  it.each(["LINK_EXPIRED", "LINK_USED", "LINK_INVALID"] as const)(
    "passes on auth-security's %s",
    async (code) => {
      const world = await makeWorld();
      const route = routeOf("wallet-payments-service.createTopUpLink");
      const token = world.link({ purpose: "topup" });
      world.links.set(token, code);
      const response = await world.post(route, bodyFor(route), {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      });
      expect((await errorOf(response)).code).toBe(code);
      expect(reached(world, route)).toHaveLength(0);
    },
  );

  it("refuses a link whose resolved expiry has passed, even if auth-security answered", async () => {
    const world = await makeWorld();
    const route = routeOf("wallet-payments-service.createTopUpLink");
    const token = world.link({ purpose: "topup", expiresAt: isoAt(world.now() - MINUTE) });
    const response = await world.post(route, bodyFor(route), {
      "x-link-token": token,
      "x-turnstile-token": TURNSTILE_OK,
    });
    expect(response.status).toBe(410);
    expect((await errorOf(response)).code).toBe("LINK_EXPIRED");
    expect(reached(world, route)).toHaveLength(0);
  });

  it("calls the service with the link's user and ref, never with the token", async () => {
    const world = await makeWorld();
    const route = routeOf("wallet-payments-service.getCheckoutUrl");
    const response = await world.send(route);
    expect(response.status).toBe(200);
    const [call] = reached(world, route);
    expect(call?.input).toMatchObject({
      userId: "0193a5b0-7c3e-7d2a-9f41-000000001001",
      refType: "order",
      refId: "0193a5b0-7c3e-7d2a-9f41-000000005001",
    });
    expect(JSON.stringify(call?.input)).not.toMatch(/lnk\d{5}x/);
  });
});

describe("link routes: OTP step-up (D-021, AUTH.md §2)", () => {
  const stepUp = linkRoutes.filter((route) => proofOf(route, "link").stepUp === "otp");

  it("are exactly closing an account or a wallet and a privacy export (unfreezing: D-093 item 2)", () => {
    expect(stepUp.map((route) => route.id).sort()).toEqual([
      "user-service.closeAccount",
      "user-service.exportData",
      "wallet-payments-service.closeWallet",
    ]);
  });

  for (const route of stepUp) {
    it(`${route.id} refuses a link not confirmed with an OTP`, async () => {
      const world = await makeWorld();
      const response = await world.send(route, { otpVerified: false });
      expect(response.status).toBe(403);
      expect((await errorOf(response)).code).toBe("OTP_REQUIRED");
      expect(reached(world, route)).toHaveLength(0);
    });

    it(`${route.id} runs once the link was confirmed with an OTP`, async () => {
      const world = await makeWorld();
      const response = await world.send(route, { otpVerified: true });
      expect(response.status).toBe(200);
      expect(reached(world, route)).toHaveLength(1);
    });
  }
});

describe("link routes: a link that needs an OTP (resolveLink's otpRequired, AUTH.md §2)", () => {
  const exempt = new Set([
    "auth-security-service.resolveLink",
    "auth-security-service.startOtp",
    "auth-security-service.verifyOtp",
    "auth-security-service.freeze",
  ]);

  for (const route of linkRoutes) {
    const allowed = exempt.has(route.id);
    it(`${route.id} ${allowed ? "works" : "refuses"} before the OTP is done`, async () => {
      const world = await makeWorld();
      const response = await world.send(route, { otpRequired: true, otpVerified: false });
      if (allowed) {
        expect(response.status).toBe(200);
      } else {
        expect(response.status).toBe(403);
        expect((await errorOf(response)).code).toBe("OTP_REQUIRED");
        expect(reached(world, route)).toHaveLength(0);
      }
    });

    it(`${route.id} works once the OTP is done`, async () => {
      const world = await makeWorld();
      const response = await world.send(route, { otpRequired: true, otpVerified: true });
      expect(response.status).toBe(200);
    });
  }

  it("unfreezing waits for the code when auth-security says the link needs one (no passkey that counts)", async () => {
    const world = await makeWorld();
    const route = routeOf("auth-security-service.unfreeze");
    const response = await world.send(route, { otpRequired: true, otpVerified: false });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("OTP_REQUIRED");
    expect(reached(world, route)).toHaveLength(0);
  });

  it("unfreezing with a passkey that counts needs no texted code: auth-security checks the pass (D-093 item 2)", async () => {
    const world = await makeWorld();
    const route = routeOf("auth-security-service.unfreeze");
    const response = await world.send(route, { otpRequired: false, otpVerified: false });
    expect(response.status).toBe(200);
    expect(reached(world, route)).toHaveLength(1);
  });

  it("the passkey registration ticket goes only to auth-security, as the link token (D-093 item 1)", async () => {
    for (const id of [
      "auth-security-service.startPasskeyRegistration",
      "auth-security-service.finishPasskeyRegistration",
    ]) {
      const world = await makeWorld();
      const route = routeOf(id);
      expect(proofOf(route, "link").purposes).toEqual(["passkey_register"]);
      const response = await world.send(route, { purpose: "passkey_register" });
      expect(response.status).toBe(200);
      expect(reached(world, route)).toHaveLength(1);
    }
  });

  it("a not_me link freezes in one tap even when the account's links need an OTP (D-035)", async () => {
    const world = await makeWorld();
    const response = await world.send(routeOf("auth-security-service.freeze"), {
      purpose: "not_me",
      otpRequired: true,
      otpVerified: false,
    });
    expect(response.status).toBe(200);
  });
});

describe("vendor routes: roles", () => {
  for (const route of vendorRoutes) {
    const proof = proofOf(route, "vendor_session");
    for (const role of VendorStaffRole.options) {
      const allowed = proof.roles.includes(role);
      it(`${route.id} ${allowed ? "lets" : "refuses"} a vendor ${role}`, async () => {
        const world = await makeWorld();
        const response = await world.send(route, { role, status: "approved" });
        if (allowed) {
          expect(response.status).toBe(200);
          expect(reached(world, route)).toHaveLength(1);
        } else {
          expect(response.status).toBe(403);
          expect((await errorOf(response)).code).toBe("FORBIDDEN");
          expect(reached(world, route)).toHaveLength(0);
        }
      });
    }
  }
});

describe("vendor routes: the vendor's status (D-023, D-040, D-047)", () => {
  const rule: Record<string, readonly string[]> = {
    approved: ["approved"],
    approved_or_inactive: ["approved", "paused", "closed"],
    any: VendorStatus.options,
  };

  for (const route of vendorRoutes) {
    const proof = proofOf(route, "vendor_session");
    for (const status of VendorStatus.options) {
      const allowed = rule[proof.vendorStatus]?.includes(status) ?? false;
      it(`${route.id} (${proof.vendorStatus}) ${allowed ? "lets" : "refuses"} a ${status} vendor`, async () => {
        const world = await makeWorld();
        const response = await world.send(route, { status });
        if (allowed) {
          expect(response.status).toBe(200);
          const [call] = reached(world, route);
          // The status travels in the actor, so services and RLS check it again (D-040).
          const input = call?.input as { actor?: { vendorStatus?: string } };
          if (input.actor !== undefined) expect(input.actor.vendorStatus).toBe(status);
        } else {
          expect(response.status).toBe(409);
          expect((await errorOf(response)).code).toBe("VENDOR_NOT_APPROVED");
          expect(reached(world, route)).toHaveLength(0);
        }
      });
    }
  }

  it("a paused or closed vendor keeps only its orders, bookings and money to read, and the set-up routes (which their services limit further)", () => {
    const open = vendorRoutes
      .filter((route) => proofOf(route, "vendor_session").vendorStatus !== "approved")
      .map((route) => route.id)
      .sort();
    expect(open).toEqual([
      "order-booking-service.listVendorBookings",
      "order-booking-service.listVendorOrders",
      "vendor-service.confirmStaffPhone",
      "vendor-service.getDocumentFile",
      "vendor-service.getSetup",
      "vendor-service.getUploadUrl",
      "vendor-service.getVendor",
      "vendor-service.saveSetup",
      "vendor-service.startStaffPhoneVerification",
      "vendor-service.updateProfile",
      "vendor-service.uploadDocument",
      "wallet-payments-service.createConnectOnboardingLink",
      "wallet-payments-service.getPayoutSetup",
      "wallet-payments-service.getVendorEarnings",
      "wallet-payments-service.getVendorStatement",
      "wallet-payments-service.listVendorPayouts",
    ]);
  });
});

describe("vendor routes: the actor comes only from the session", () => {
  it("vendor A cannot act for vendor B: the actor is A's whatever the body says", async () => {
    const world = await makeWorld();
    const route = routeOf("order-booking-service.accept");
    const forged = {
      kind: "vendor",
      id: VENDOR_B,
      vendorId: VENDOR_B,
      role: "owner",
      locationIds: [],
      vendorStatus: "approved",
      via: "portal",
    };
    const refused = await world.send(route, {
      vendorId: VENDOR_A,
      body: { ...bodyFor(route), actor: forged },
    });
    expect(refused.status).toBe(400);
    expect((await errorOf(refused)).code).toBe("VALIDATION_FAILED");
    expect(reached(world, route)).toHaveLength(0);

    const ok = await world.send(route, { vendorId: VENDOR_A });
    expect(ok.status).toBe(200);
    const [call] = reached(world, route);
    expect(call?.input).toMatchObject({
      actor: { kind: "vendor", vendorId: VENDOR_A, via: "portal", vendorStatus: "approved" },
    });
  });

  it("getVendor reads only the session's own vendor", async () => {
    const world = await makeWorld();
    const route = routeOf("vendor-service.getVendor");
    const refused = await world.send(route, { vendorId: VENDOR_A, body: { vendorId: VENDOR_B } });
    expect(refused.status).toBe(400);
    expect(reached(world, route)).toHaveLength(0);
    const ok = await world.send(route, { vendorId: VENDOR_A, body: {} });
    expect(ok.status).toBe(200);
    expect(reached(world, route)[0]?.input).toEqual({ vendorId: VENDOR_A });
  });

  it("Get started step 2 (D-191): the store under review is the session's; a forged store or actor, or no session, reaches nothing", async () => {
    const world = await makeWorld();
    for (const id of ["vendor-service.saveSetup", "vendor-service.getSetup"] as const) {
      const route = routeOf(id);
      for (const forged of [
        { vendorId: VENDOR_B },
        { actor: { kind: "vendor", vendorId: VENDOR_B } },
      ]) {
        const refused = await world.send(route, {
          vendorId: VENDOR_A,
          status: "under_review",
          body: { ...bodyFor(route), ...forged },
        });
        expect(refused.status, id).toBe(400);
      }
      const anonymous = await world.post(route, bodyFor(route), {});
      expect(anonymous.status, id).toBe(401);
      expect((await errorOf(anonymous)).code).toBe("SESSION_INVALID");
      expect(reached(world, route)).toHaveLength(0);

      const ok = await world.send(route, { vendorId: VENDOR_A, status: "under_review" });
      expect(ok.status, id).toBe(200);
      expect(reached(world, route)[0]?.input).toMatchObject({
        actor: { kind: "vendor", vendorId: VENDOR_A, vendorStatus: "under_review", via: "portal" },
      });
    }
  });

  it("a dispute message's author is the session's vendor actor", async () => {
    const world = await makeWorld();
    const route = routeOf("reviews-disputes-service.addDisputeMessage");
    const ok = await world.send(route, { vendorId: VENDOR_A });
    expect(ok.status).toBe(200);
    expect(reached(world, route)[0]?.input).toMatchObject({
      author: { type: "vendor", actor: { kind: "vendor", vendorId: VENDOR_A, via: "portal" } },
    });
  });

  it("refuses every supplied field a browser sends, on every route", async () => {
    const world = await makeWorld();
    const sample: Record<string, unknown> = {
      token: "A".repeat(43),
      linkToken: "A".repeat(43),
      staffJwt: "aa.bb.cc",
      userId: VENDOR_B,
      refType: "order",
      refId: VENDOR_B,
      ref: "D4821",
      vendorId: VENDOR_B,
      authUserId: VENDOR_B,
      twoFactorAt: isoAt(world.now()),
      method: "web",
      phoneE164: "+14165550199",
      buttonToken: "B".repeat(22),
      code: "4F9",
      actor: { kind: "vendor" },
      author: { type: "customer", userId: VENDOR_B },
    };
    let checked = 0;
    for (const route of [...linkRoutes, ...vendorRoutes, ...staffRoutes, ...applicantRoutes]) {
      for (const field of route.web.supplied) {
        expect(Object.hasOwn(sample, field), `${route.id}: no sample for ${field}`).toBe(true);
        const response = await world.send(route, {
          body: { ...bodyFor(route), [field]: sample[field] },
        });
        expect(response.status, `${route.id} ${field}`).toBe(400);
        const error = await errorOf(response);
        expect(error.code).toBe("VALIDATION_FAILED");
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(world.serviceCalls()).toHaveLength(0);
  });
});

describe("fresh 2FA within 10 minutes (D-036, AUTH.md §4)", () => {
  const fresh = [
    ...vendorRoutes.filter((route) => proofOf(route, "vendor_session").freshTwoFactor),
    ...staffRoutes.filter((route) => proofOf(route, "staff_session").freshTwoFactor),
  ];

  it("are the payout setup, staff approvals and staff lifts (D-088 item 4)", () => {
    expect(fresh.map((route) => route.id).sort()).toEqual([
      "auth-security-service.approveStaffAction",
      "auth-security-service.liftBlock",
      "wallet-payments-service.createConnectOnboardingLink",
    ]);
  });

  for (const route of fresh) {
    it(`${route.id} accepts a 2FA from 9 minutes ago`, async () => {
      const world = await makeWorld();
      const twoFactorAt = isoAt(world.now() - 9 * MINUTE);
      const response = await world.send(route, { twoFactorAt });
      expect(response.status).toBe(200);
      const [call] = reached(world, route);
      if (route.web.supplied.includes("twoFactorAt")) {
        // Passed on so the wallet checks the 10 minutes again (D-036).
        expect(call?.input).toMatchObject({ twoFactorAt });
      }
    });

    it.each([
      ["11 minutes ago", -11 * MINUTE],
      ["in the future", 5 * MINUTE],
    ])(`${route.id} refuses a 2FA from %s`, async (_label, offset) => {
      const world = await makeWorld();
      const response = await world.send(route, { twoFactorAt: isoAt(world.now() + offset) });
      expect(response.status).toBe(403);
      expect((await errorOf(response)).code).toBe("TWO_FACTOR_REQUIRED");
      expect(reached(world, route)).toHaveLength(0);
    });
  }

  it("routes without the rule accept an older 2FA", async () => {
    const world = await makeWorld();
    const route = routeOf("order-booking-service.listVendorOrders");
    const response = await world.send(route, { twoFactorAt: isoAt(world.now() - 6 * 60 * MINUTE) });
    expect(response.status).toBe(200);
  });
});

describe("staff routes: roles", () => {
  for (const route of staffRoutes) {
    const proof = proofOf(route, "staff_session");
    for (const role of StaffRole.options) {
      const allowed = proof.roles.includes(role);
      it(`${route.id} ${allowed ? "lets" : "refuses"} staff ${role}`, async () => {
        const world = await makeWorld();
        const response = await world.send(route, { role });
        if (allowed) {
          expect(response.status).toBe(200);
          expect(reached(world, route)).toHaveLength(1);
        } else {
          expect(response.status).toBe(403);
          expect((await errorOf(response)).code).toBe("FORBIDDEN");
          expect(reached(world, route)).toHaveLength(0);
        }
      });
    }
  }

  it("builds the staff actor from the session for admin-service", async () => {
    const world = await makeWorld();
    const route = routeOf("admin-service.listReviewItems");
    const response = await world.send(route, { role: "ops" });
    expect(response.status).toBe(200);
    expect(reached(world, route)[0]?.input).toMatchObject({
      actor: { kind: "staff", role: "ops", via: "admin_portal" },
    });
  });

  it("refuses a staff session without the Access token, before asking auth-security", async () => {
    const world = await makeWorld();
    const route = routeOf("admin-service.listReviewItems");
    const headers = await world.credentialsFor(route);
    delete headers["cf-access-jwt-assertion"];
    const response = await world.post(route, bodyFor(route), headers);
    expect(response.status).toBe(401);
    expect((await errorOf(response)).code).toBe("UNAUTHENTICATED");
    expect(world.calls()).toHaveLength(0);
  });
});

describe("staff routes: the Access sign-in and the staff session are one person (D-080)", () => {
  const route = routeOf("admin-service.listReviewItems");
  const send = async (
    world: Awaited<ReturnType<typeof makeWorld>>,
    staffEmail: string,
    accessEmail: string | undefined,
  ) =>
    world.post(route, bodyFor(route), {
      authorization: `Bearer ${world.staffJwt({ email: staffEmail })}`,
      "cf-access-jwt-assertion": await world.accessJwt({ claims: { email: accessEmail } }),
    });

  it("lets the same email through, whatever its case or surrounding spaces", async () => {
    const world = await makeWorld();
    expect((await send(world, "staff@heydovo.test", "staff@heydovo.test")).status).toBe(200);
    expect((await send(world, "Staff@HeyDovo.test", " staff@heydovo.TEST ")).status).toBe(200);
    expect(reached(world, route)).toHaveLength(2);
  });

  it("refuses another staff member's Access sign-in: UNAUTHENTICATED, the generic message", async () => {
    const world = await makeWorld();
    const response = await send(world, "finance@heydovo.test", "support@heydovo.test");
    expect(response.status).toBe(401);
    const error = await errorOf(response);
    expect(error.code).toBe("UNAUTHENTICATED");
    expect(error.message).toBe("The request could not be completed");
    expect(reached(world, route)).toHaveLength(0);
  });

  it("refuses an Access token with no email before asking auth-security", async () => {
    const world = await makeWorld();
    const response = await send(world, "staff@heydovo.test", undefined);
    expect(response.status).toBe(401);
    expect((await errorOf(response)).code).toBe("UNAUTHENTICATED");
    expect(world.calls()).toHaveLength(0);
  });

  it("refuses a staff session answer without an email (fail closed: 503)", async () => {
    const world = await makeWorld();
    const stub = world.fakes["AUTH_SECURITY_ADMIN_PORTAL"]?.stub as Record<string, unknown>;
    stub["verifyStaffSession"] = () =>
      Promise.resolve({ twoFactorAt: isoAt(world.now()), staffId: STAFF_ID, role: "owner" });
    const response = await send(world, "staff@heydovo.test", "staff@heydovo.test");
    expect(response.status).toBe(503);
    expect(reached(world, route)).toHaveLength(0);
  });

  it("the same rule on auth-security's own staff routes (approvals, blocks)", async () => {
    const world = await makeWorld();
    const approve = routeOf("auth-security-service.approveStaffAction");
    const response = await world.post(approve, bodyFor(approve), {
      authorization: `Bearer ${world.staffJwt({ email: "finance@heydovo.test" })}`,
      "cf-access-jwt-assertion": await world.accessJwt(),
    });
    expect(response.status).toBe(401);
    expect(world.serviceCalls()).toHaveLength(0);
  });
});

describe("applicant routes (D-023)", () => {
  it("are exactly sign-up, the application and its upload (URL, deprecated; file, D-194)", () => {
    expect(applicantRoutes.map((route) => route.id).sort()).toEqual([
      "vendor-service.apply",
      "vendor-service.getApplication",
      "vendor-service.getApplicationUploadUrl",
      "vendor-service.uploadApplicationDocument",
    ]);
  });

  for (const route of applicantRoutes) {
    it(`${route.id} takes the applicant's own auth id from the session`, async () => {
      const world = await makeWorld();
      const jwt = world.applicantJwt({ authUserId: VENDOR_A, email: "owner@shop.test" });
      const response = await world.post(route, bodyFor(route), {
        authorization: `Bearer ${jwt}`,
        "x-turnstile-token": TURNSTILE_VENDOR,
      });
      expect(response.status).toBe(200);
      expect(reached(world, route)[0]?.input).toMatchObject({ authUserId: VENDOR_A });
    });

    // Whether a session has a vendor membership is auth-security's to say (step 6); this proves the
    // gateway passes that refusal on and calls nothing.
    it(`${route.id} passes on the applicant check's refusal of a vendor member`, async () => {
      const world = await makeWorld();
      const jwt = world.vendorJwt({ status: "applied" });
      world.applicants.set(jwt, "FORBIDDEN");
      const response = await world.post(route, bodyFor(route), {
        authorization: `Bearer ${jwt}`,
        "x-turnstile-token": TURNSTILE_VENDOR,
      });
      expect(response.status).toBe(403);
      expect(reached(world, route)).toHaveLength(0);
    });

    it(`${route.id} asks auth-security's verifyApplicantSession, on the vendor portal's entrypoint (D-080)`, async () => {
      const world = await makeWorld();
      const jwt = world.applicantJwt();
      const response = await world.post(route, bodyFor(route), {
        authorization: `Bearer ${jwt}`,
        "x-turnstile-token": TURNSTILE_VENDOR,
      });
      expect(response.status).toBe(200);
      const checks = world.calls().filter((call) => call.method === "verifyApplicantSession");
      expect(checks).toEqual([
        expect.objectContaining({ binding: "AUTH_SECURITY_VENDOR_PORTAL", input: { jwt } }),
      ]);
      // A vendor session check is never asked for a sign-up route.
      expect(world.calls().some((call) => call.method === "verifyVendorSession")).toBe(false);
    });

    it(`${route.id} refuses a session auth-security does not know (SESSION_INVALID)`, async () => {
      const world = await makeWorld();
      const response = await world.post(route, bodyFor(route), {
        authorization: "Bearer unknown.payload.signature",
        "x-turnstile-token": TURNSTILE_VENDOR,
      });
      expect(response.status).toBe(401);
      expect((await errorOf(response)).code).toBe("SESSION_INVALID");
      expect(reached(world, route)).toHaveLength(0);
    });
  }

  // auth-security decides that an applicant has no membership (step 6); the gateway passes it on.
  it("passes on auth-security's refusal of an applicant's session on every vendor route", async () => {
    const world = await makeWorld();
    for (const route of vendorRoutes) {
      const jwt = world.applicantJwt();
      world.vendors.set(jwt, "FORBIDDEN");
      const response = await world.post(route, bodyFor(route), {
        authorization: `Bearer ${jwt}`,
        ...(route.web.turnstile ? { "x-turnstile-token": TURNSTILE_VENDOR } : {}),
      });
      expect(response.status, route.id).toBe(403);
    }
    expect(world.serviceCalls()).toHaveLength(0);
  });
});

describe("sessions: what auth-security answers, and failing closed", () => {
  const route = routeOf("order-booking-service.listVendorOrders");

  it.each([
    ["SESSION_INVALID", 401],
    ["TWO_FACTOR_REQUIRED", 403],
    ["FORBIDDEN", 403],
  ] as const)("passes on %s", async (code, status) => {
    const world = await makeWorld();
    const jwt = world.vendorJwt();
    world.vendors.set(jwt, code);
    const response = await world.post(route, bodyFor(route), { authorization: `Bearer ${jwt}` });
    expect(response.status).toBe(status);
    expect((await errorOf(response)).code).toBe(code);
    expect(reached(world, route)).toHaveLength(0);
  });

  it("refuses with 503 when auth-security cannot be reached", async () => {
    const world = await makeWorld();
    const jwt = world.vendorJwt();
    const fake = world.fakes["AUTH_SECURITY_VENDOR_PORTAL"];
    for (let i = 0; i < 3; i++) fake?.failNext("verifyVendorSession", "transport");
    const response = await world.post(route, bodyFor(route), { authorization: `Bearer ${jwt}` });
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
    expect(reached(world, route)).toHaveLength(0);
  });

  it("refuses a missing or malformed bearer token without asking auth-security", async () => {
    const world = await makeWorld();
    for (const authorization of [
      undefined,
      "Bearer",
      "Bearer not-a-jwt",
      "Basic aa.bb.cc",
      "aa.bb.cc",
    ]) {
      const headers: Record<string, string> = {};
      if (authorization !== undefined) headers["authorization"] = authorization;
      const response = await world.post(route, bodyFor(route), headers);
      expect(response.status).toBe(401);
      expect((await errorOf(response)).code).toBe("SESSION_INVALID");
    }
    expect(world.calls()).toHaveLength(0);
  });

  // Which kind of session a JWT is, is auth-security's answer (step 6); the gateway passes it on.
  it("passes on auth-security's refusal of a staff session on a vendor route, and the reverse", async () => {
    const world = await makeWorld();
    const staffJwt = world.staffJwt();
    world.vendors.set(staffJwt, "FORBIDDEN");
    const asVendor = await world.post(route, bodyFor(route), {
      authorization: `Bearer ${staffJwt}`,
    });
    expect(asVendor.status).toBe(403);

    const staffRoute = routeOf("admin-service.listReviewItems");
    const vendorJwt = world.vendorJwt();
    world.staff.set(vendorJwt, "FORBIDDEN");
    const asStaff = await world.post(staffRoute, bodyFor(staffRoute), {
      authorization: `Bearer ${vendorJwt}`,
      "cf-access-jwt-assertion": await world.accessJwt(),
    });
    expect(asStaff.status).toBe(403);
    expect(world.serviceCalls()).toHaveLength(0);
  });

  it("a link token opens no session route", async () => {
    const world = await makeWorld();
    const response = await world.post(route, bodyFor(route), { "x-link-token": world.link() });
    expect(response.status).toBe(401);
    expect(world.calls()).toHaveLength(0);
  });
});

describe("the embedded pay page: wallet getPaymentSession (D-152)", () => {
  const route = routeOf("wallet-payments-service.getPaymentSession");
  const SECRET = "pi_000_secret_000";

  it("is a secure-pages route on a pay_link link, Turnstile and the strict limit, user and ref from the link", () => {
    expect(route.web.app).toBe("secure-pages");
    expect(route.web.proof).toEqual({ kind: "link", purposes: ["pay_link"] });
    expect(route.web.turnstile).toBe(true);
    expect(route.web.rateLimit).toBe("strict");
    expect([...route.web.supplied].sort()).toEqual(["refId", "refType", "userId"]);
    expect(route.sensitive).toBe(true);
  });

  it.each(LinkPurpose.options.filter((purpose) => purpose !== "pay_link"))(
    "a %s link cannot get a payment session",
    async (purpose) => {
      const world = await makeWorld();
      const response = await world.send(route, { purpose });
      expect(response.status).toBe(404);
      expect((await errorOf(response)).code).toBe("LINK_INVALID");
      expect(reached(world, route)).toHaveLength(0);
    },
  );

  it("calls the wallet with exactly the link's user and ref, and the page gets the client secret, never stored by a cache", async () => {
    const world = await makeWorld();
    const token = world.link({ purpose: "pay_link" });
    const response = await world.post(
      route,
      {},
      {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json<{ clientSecret: string }>()).clientSecret).toBe(SECRET);
    const [call] = reached(world, route);
    expect(call?.input).toEqual({ userId: USER_A, refType: "order", refId: ORDER_A });
  });

  it("takes a booking link's own user and ref, whatever they are", async () => {
    const world = await makeWorld();
    const userId = "0193a5b0-7c3e-7d2a-9f41-000000001777";
    const refId = "0193a5b0-7c3e-7d2a-9f41-000000005777";
    const token = world.link({ purpose: "pay_link", userId, refType: "booking", refId });
    const response = await world.post(
      route,
      {},
      { "x-link-token": token, "x-turnstile-token": TURNSTILE_OK },
    );
    expect(response.status).toBe(200);
    expect(reached(world, route)[0]?.input).toEqual({ userId, refType: "booking", refId });
  });

  it.each([
    ["userId", { userId: "0193a5b0-7c3e-7d2a-9f41-000000009999" }],
    ["refType", { refType: "booking" }],
    ["refId", { refId: "0193a5b0-7c3e-7d2a-9f41-000000009999" }],
    ["all three", { userId: USER_A, refType: "order", refId: ORDER_A }],
    ["a case variant", { UserId: USER_A }],
    ["a prototype key", JSON.parse(`{"__proto__":{"userId":"${USER_A}"}}`) as object],
  ])("refuses %s sent by the browser, even matching the link's", async (_, body) => {
    const world = await makeWorld();
    const response = await world.send(route, { body });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).code).toBe("VALIDATION_FAILED");
    expect(reached(world, route)).toHaveLength(0);
  });

  it("refuses a pay_link with no order or booking bound to it as LINK_INVALID", async () => {
    const world = await makeWorld();
    const token = world.link({ purpose: "pay_link", noRef: true });
    const response = await world.post(
      route,
      {},
      {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      },
    );
    expect(response.status).toBe(404);
    expect((await errorOf(response)).code).toBe("LINK_INVALID");
    expect(world.serviceCalls()).toHaveLength(0);
  });

  it("answers OTP_REQUIRED, reaching no wallet, while a link that needs the code has none", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { otpRequired: true, otpVerified: false });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("OTP_REQUIRED");
    expect(reached(world, route)).toHaveLength(0);
  });

  it("runs once a link that needs the code has it", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { otpRequired: true, otpVerified: true });
    expect(response.status).toBe(200);
    expect(reached(world, route)).toHaveLength(1);
  });

  it("needs Turnstile", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { turnstile: null });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
    expect(world.calls()).toHaveLength(0);
  });

  it("is counted on the strict limit per IP and per link user", async () => {
    const world = await makeWorld({ limits: { strict: 1 } });
    expect((await world.send(route)).status).toBe(200);
    const refused = await world.send(route);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    // The same link user from another IP: refused by the per-subject count.
    const token = world.link({ purpose: "pay_link" });
    const other = await world.post(
      route,
      {},
      {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
        "cf-connecting-ip": "198.51.100.9",
      },
    );
    expect(other.status).toBe(429);
    expect(world.limiters.strict.keys).toContain(
      `wallet-payments-service.getPaymentSession|sub|user:${USER_A}`,
    );
    expect(reached(world, route)).toHaveLength(1);
  });

  it.each([
    ["CONFLICT", 409],
    ["LINK_EXPIRED", 410],
    ["NOT_FOUND", 404],
    ["FORBIDDEN", 403],
  ] as const)("passes on the wallet's %s with the one generic message", async (code, status) => {
    const world = await makeWorld();
    world.fakes["WALLET_PAYMENTS_SECURE_PAGES"]?.failNext("getPaymentSession", { code });
    const response = await world.send(route);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const error = await errorOf(response);
    expect(error.code).toBe(code);
    expect(error.message).toBe("The request could not be completed");
  });

  it("never writes the client secret or the link token to a log line", async () => {
    const world = await makeWorld({ env: { LOG_LEVEL: "debug" } });
    const token = world.link({ purpose: "pay_link" });
    const response = await world.post(
      route,
      {},
      {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      },
    );
    expect(response.status).toBe(200);
    expect(world.logLines.length).toBeGreaterThan(0);
    const logged = JSON.stringify(world.logLines);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(token);
  });

  it("never logs a client secret the wallet sent in an answer that breaks the contract", async () => {
    const world = await makeWorld({ env: { LOG_LEVEL: "debug" } });
    const leaked = "pi_000_secret_zzzleakedzzz";
    const stub = world.fakes["WALLET_PAYMENTS_SECURE_PAGES"]?.stub as Record<string, unknown>;
    stub["getPaymentSession"] = () =>
      Promise.resolve({ clientSecret: leaked, amountCents: -1, expiresAt: "soon" });
    const response = await world.send(route);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(leaked);
    expect(world.logLines.some((line) => line["message"] === "upstream_failed")).toBe(true);
    expect(JSON.stringify(world.logLines)).not.toContain("zzzleaked");
  });
});

describe("the short tracking link (D-153): order-booking getTrackLink is the agent's only", () => {
  it("has no route and is on no binding the gateway holds", async () => {
    expect([...ROUTES.values()].some((r) => r.name === "getTrackLink")).toBe(false);
    for (const spec of BINDINGS) expect(spec.methods).not.toContain("getTrackLink");
    const world = await makeWorld();
    const response = await world.post(
      "/api/order-booking-service/getTrackLink",
      { refId: ORDER_A, userId: USER_A, idempotencyKey: "0193a5b0-7c3e-7d2a-9f41-00000000a001" },
      { "x-link-token": world.link({ purpose: "track" }), "x-turnstile-token": TURNSTILE_OK },
    );
    expect(response.status).toBe(404);
    expect((await errorOf(response)).code).toBe("NOT_FOUND");
    expect(world.calls()).toHaveLength(0);
  });
});
