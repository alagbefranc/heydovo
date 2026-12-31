import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ALL_EVENTS,
  ALL_METHODS,
  AUTH_AGENT_ENTRYPOINT,
  authSecurityEvents,
  authSecurityMethods,
  type MethodDef,
  RPC,
  SECURE_LINK_PURPOSES_BY_CALLER,
  ServiceName,
  WALLET_ENTRYPOINTS,
  BACKUP_ENTRYPOINTS,
  inputFields,
  MESSAGING_CODE_ENTRYPOINT,
  messagingGatewayMethods,
  NOTIFICATION_SECURITY_ENTRYPOINT,
  notificationMethods,
  USER_AGENT_ENTRYPOINT,
  USER_MESSAGING_ENTRYPOINT,
  USER_ORDER_BOOKING_ENTRYPOINT,
  USER_NOTIFICATION_ENTRYPOINT,
  USER_SECURITY_ENTRYPOINT,
  userServiceMethods,
  WALLET_MONEY_METHODS,
  WEB_API,
  WEB_ENTRYPOINT,
  webPath,
} from "../src";
import { schemaVocabulary } from "./support/describe-schema";

/** Rules that hold across every contract, whoever wrote it (docs/SECURITY.md, docs/ALGORITHMS.md). */

/** Named types that are secrets or proofs. */
const SECRET_TYPES = [
  "Pin",
  "OtpCode",
  "LinkToken",
  "ButtonToken",
  "SessionJwt",
  "ActionCode",
  "PickupCode",
  "ApprovalId",
  "OneTimeSecret",
  "EmailAddress",
  "EmailAddressHash",
  "PaymentClientSecret",
  "SetupClientSecret",
];

/** A field name that suggests a secret or raw message text. In an event it must be marked sensitive. */
const RISKY_NAME =
  /^(pin|pinConfirm|otp|otpCode|code|password|cardNumber|pan|cvv|token|linkToken|buttonToken|jwt|text|body|rawText|message)$/;

const fieldsOf = (schema: z.ZodType): [string, z.ZodType][] =>
  schema instanceof z.ZodObject ? Object.entries<z.ZodType>(schema.shape) : [];

const secretsIn = (schema: z.ZodType): string[] =>
  [...schemaVocabulary(schema).named].filter((name) => SECRET_TYPES.includes(name));

describe("events never leak a secret", () => {
  it.each(ALL_EVENTS.map((def) => [def.type, def] as const))("%s", (type, def) => {
    const { named } = schemaVocabulary(def.data);
    for (const secret of [
      "Pin",
      "OtpCode",
      "LinkToken",
      "ButtonToken",
      "SessionJwt",
      "ActionCode",
    ]) {
      expect(named.has(secret), `${type} carries a ${secret}`).toBe(false);
    }
    for (const [field, schema] of fieldsOf(def.data)) {
      const risky = RISKY_NAME.test(field) || secretsIn(schema).length > 0;
      if (risky)
        expect(def.sensitive, `${type}.${field} must be listed in "sensitive"`).toContain(field);
    }
  });

  it("an approval id travels only in pin.verified and dispute.resolved, a pickup code only in order.ready", () => {
    const carrying = (name: string) =>
      ALL_EVENTS.filter((def) => schemaVocabulary(def.data).named.has(name)).map((def) => def.type);
    for (const type of carrying("ApprovalId"))
      expect(["pin.verified", "dispute.resolved"]).toContain(type);
    expect(carrying("PickupCode")).toEqual(["order.ready"]);
  });

  it("message.received carries only the redacted text", () => {
    const def = ALL_EVENTS.find((event) => event.type === "message.received");
    if (def === undefined) return;
    const fields = fieldsOf(def.data).map(([field]) => field);
    expect(fields).toContain("textRedacted");
    expect(fields).not.toContain("text");
  });
});

describe("methods mark every secret they handle", () => {
  it.each(ALL_METHODS.map((def) => [def.id, def] as const))("%s", (_id, def) => {
    for (const [field, schema] of fieldsOf(def.input)) {
      if (secretsIn(schema).length > 0) {
        expect(
          def.sensitive,
          `${def.id}: input "${field}" must be listed in "sensitive"`,
        ).toContain(field);
      }
    }
    for (const [field, schema] of fieldsOf(def.output)) {
      const secrets = secretsIn(schema);
      expect(secrets, `${def.id}: an output never carries a PIN or a one-time code`).not.toContain(
        "Pin",
      );
      expect(secrets).not.toContain("OtpCode");
      if (secrets.length > 0) {
        expect(
          def.sensitiveOutput,
          `${def.id}: output "${field}" must be listed in "sensitiveOutput"`,
        ).toContain(field);
      }
    }
  });
});

describe("what a browser can reach", () => {
  const webFacing = ALL_METHODS.filter((def) => def.web !== undefined);

  it.each(webFacing.map((def) => [def.id, def] as const))(
    "%s never trusts the browser for who is asking",
    (_id, def) => {
      const route = def.web;
      if (route === undefined) return;
      const fields = fieldsOf(def.input);
      for (const [field, schema] of fields) {
        const { named } = schemaVocabulary(schema);
        // The gateway attaches the link token or the session; it is never part of a request body.
        if (named.has("SessionJwt") || named.has("LinkToken") || named.has("VendorActor")) {
          expect(route.supplied, `${def.id}: "${field}" must be supplied by the gateway`).toContain(
            field,
          );
        }
      }
      const names = fields.map(([field]) => field);
      const identity: Record<string, string[]> = {
        link: ["userId"],
        vendor_session: ["vendorId", "staffId", "actor"],
        applicant_session: ["authUserId"],
        staff_session: ["staffId", "actor"],
      };
      for (const field of identity[route.proof.kind] ?? []) {
        if (names.includes(field))
          expect(route.supplied, `${def.id}: "${field}" comes from the proof`).toContain(field);
      }
      if (route.proof.kind === "link") expect(route.proof.purposes.length).toBeGreaterThan(0);
      if (route.proof.kind === "vendor_session" || route.proof.kind === "staff_session")
        expect(route.proof.roles.length).toBeGreaterThan(0);
      expect(route.entrypoint).toBe(WEB_ENTRYPOINT[route.app]);
    },
  );

  it("only these wallet methods are web-facing", () => {
    const wallet = webFacing
      .filter((def) => def.service === "wallet-payments-service")
      .map((def) => def.name);
    expect(wallet.sort()).toEqual([
      "closeWallet",
      "createConnectOnboardingLink",
      "createTopUpLink",
      "getCheckoutUrl",
      "getPaymentSession",
      "getPayoutSetup",
      "getVault",
      "getVendorEarnings",
      "getVendorStatement",
      "listCards",
      "listVendorPayouts",
      "removeCard",
      "setDefaultCard",
      "startCardSetup",
    ]);
  });

  it("only auth-security ever receives a link token (D-021)", () => {
    for (const def of ALL_METHODS) {
      const takesToken = fieldsOf(def.input).some(([, schema]) =>
        schemaVocabulary(schema).named.has("LinkToken"),
      );
      if (takesToken)
        expect(def.service, `${def.id} takes a link token`).toBe("auth-security-service");
    }
  });

  it("a session token reaches only auth-security, with no exception (owner, 2026-11-30)", () => {
    for (const def of ALL_METHODS) {
      const takesJwt = fieldsOf(def.input).some(([, schema]) =>
        schemaVocabulary(schema).named.has("SessionJwt"),
      );
      if (takesJwt)
        expect(def.service, `${def.id} takes a session token`).toBe("auth-security-service");
    }
  });

  it("payout setup, staff approvals and staff lifts need a fresh 2FA (AUTH.md §4, D-088 item 4)", () => {
    const fresh = webFacing.filter((def) => {
      const proof = def.web?.proof;
      return (
        (proof?.kind === "vendor_session" || proof?.kind === "staff_session") &&
        proof.freshTwoFactor
      );
    });
    expect(fresh.map((def) => def.id).sort()).toEqual([
      "auth-security-service.approveStaffAction",
      "auth-security-service.liftBlock",
      "wallet-payments-service.createConnectOnboardingLink",
    ]);
    const payout = RPC["wallet-payments-service"].createConnectOnboardingLink.web;
    expect(payout?.proof).toMatchObject({ kind: "vendor_session", roles: ["owner"] });
    expect(payout?.supplied).toContain("actor");
  });

  it("closing an account or a wallet and a privacy export need an OTP on the link (D-021, AUTH.md §2); unfreezing asks for it through the link (D-093 item 2)", () => {
    const stepUp = webFacing.filter(
      (def) => def.web?.proof.kind === "link" && def.web.proof.stepUp === "otp",
    );
    // Unfreezing: the code without a passkey that counts, the passkey's pass with one (D-093
    // item 2): auth-security says which (`otpRequired`) and checks it again, so no route-level step.
    expect(stepUp.map((def) => def.id).sort()).toEqual([
      "user-service.closeAccount",
      "user-service.exportData",
      "wallet-payments-service.closeWallet",
    ]);
  });

  it("every link purpose a route uses can be resolved, and can get an OTP where the route needs one", () => {
    const auth = RPC["auth-security-service"];
    const purposesOf = (def: MethodDef): readonly string[] =>
      def.web?.proof.kind === "link" ? def.web.proof.purposes : [];
    const resolvable = purposesOf(auth.resolveLink);
    const otpStart = purposesOf(auth.startOtp);
    const otpVerify = purposesOf(auth.verifyOtp);
    for (const def of webFacing) {
      const proof = def.web?.proof;
      if (proof?.kind !== "link") continue;
      for (const purpose of proof.purposes) {
        expect(resolvable, `${def.id}: ${purpose}`).toContain(purpose);
        if (proof.stepUp === "otp") {
          expect(otpStart, `${def.id}: OTP for ${purpose}`).toContain(purpose);
          expect(otpVerify, `${def.id}: OTP for ${purpose}`).toContain(purpose);
        }
      }
    }
    expect(auth.unfreeze.errors).toContain("BLOCK_NOT_LIFTABLE");
  });

  it("sign-up exposes only the applicant routes, and onboarding routes are the listed few (D-023)", () => {
    const applicant = webFacing
      .filter((def) => def.web?.proof.kind === "applicant_session")
      .map((def) => def.id);
    expect(applicant.sort()).toEqual([
      "vendor-service.apply",
      "vendor-service.getApplication",
      "vendor-service.getApplicationUploadUrl",
      "vendor-service.uploadApplicationDocument",
    ]);
    const onboarding = webFacing
      .filter(
        (def) => def.web?.proof.kind === "vendor_session" && def.web.proof.vendorStatus === "any",
      )
      .map((def) => def.id);
    expect(onboarding.sort()).toEqual([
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
    ]);
    // D-194: a document upload is the owner's alone and strictly limited, on both doors.
    for (const name of ["uploadDocument", "uploadApplicationDocument"] as const) {
      expect(RPC["vendor-service"][name].web?.rateLimit, name).toBe("strict");
    }
    const upload = RPC["vendor-service"].uploadDocument.web?.proof;
    expect(upload?.kind === "vendor_session" ? upload.roles : []).toEqual(["owner"]);
    const apply = RPC["vendor-service"].apply.web;
    expect(apply?.turnstile).toBe(true);
    expect(apply?.rateLimit).toBe("signup");
  });

  it("the catalogue's vendor routes: staff change stock and nothing else (AUTH.md §7, D-209)", () => {
    const rolesOf = (name: keyof (typeof RPC)["catalogue-quotes-service"]) => {
      const proof = RPC["catalogue-quotes-service"][name].web?.proof;
      return proof?.kind === "vendor_session" ? proof.roles : [];
    };
    const writes = Object.values(RPC["catalogue-quotes-service"])
      .filter((def) => def.kind === "write" && def.web?.app === "vendor-portal")
      .map((def) => def.name);
    expect(
      writes.filter((name) => rolesOf(name as Parameters<typeof rolesOf>[0]).includes("staff")),
    ).toEqual(["setProductStock"]);
    for (const name of [
      "getVendorProduct",
      "getVendorService",
      "uploadProductImage",
      // The menu import (the owner, 2026-12-23): its reads too, since a draft shows prices to set.
      "startImport",
      "addImportRows",
      "addImportPage",
      "getImport",
      "listImports",
      "saveImportItem",
      "publishImport",
      "discardImport",
    ] as const) {
      expect(rolesOf(name), name).toEqual(["owner", "manager"]);
    }
    expect(rolesOf("getProductImages")).toEqual(["owner", "manager", "staff"]);
    // A file, so counted strictly, as the document uploads are (D-194).
    expect(RPC["catalogue-quotes-service"].uploadProductImage.web?.rateLimit).toBe("strict");
    expect(RPC["catalogue-quotes-service"].addImportPage.web?.rateLimit).toBe("strict");
  });

  it("the store's money: earnings for owner and manager, statements and payouts for the owner alone (AUTH.md §7)", () => {
    const wallet = RPC["wallet-payments-service"];
    const rolesOf = (name: keyof typeof wallet) => {
      const proof = wallet[name].web?.proof;
      return proof?.kind === "vendor_session" ? proof.roles : [];
    };
    expect(rolesOf("getVendorEarnings")).toEqual(["owner", "manager"]);
    for (const name of [
      "getVendorStatement",
      "listVendorPayouts",
      "createConnectOnboardingLink",
      "getPayoutSetup",
    ] as const) {
      expect(rolesOf(name), name).toEqual(["owner"]);
    }
  });

  it("where a store's payout set-up stands (D-256): a plain read, answering a state and a date alone", () => {
    const { getPayoutSetup } = RPC["wallet-payments-service"];
    expect(getPayoutSetup).toMatchObject({
      kind: "read",
      callers: [],
      web: {
        app: "vendor-portal",
        rateLimit: "standard",
        supplied: ["actor"],
        proof: { vendorStatus: "any", freshTwoFactor: false },
      },
    });
    // The store is the actor's own: an account or a vendor id in the body is refused.
    expect(inputFields(getPayoutSetup)).toEqual(["actor"]);
    // `unknown` is an answer, so api-gateway does not ask (and Stripe is not called) again.
    expect(getPayoutSetup.output.parse({ state: "unknown" })).toEqual({ state: "unknown" });
    expect(getPayoutSetup.errors).toEqual(["FORBIDDEN"]);
    // What the wallet might add by mistake never leaves the gateway.
    expect(
      getPayoutSetup.output.parse({
        state: "action_needed",
        accountId: "acct_x",
        requirements: ["identity.individual.id_numbers"],
      }),
    ).toEqual({ state: "action_needed" });
  });

  it("the store's days are cut in its own zone, which the wallet reads itself: never sent by a page", () => {
    const wallet = RPC["wallet-payments-service"];
    const period = { from: "2026-12-01", to: "2026-12-31" };
    const actor = {
      kind: "vendor",
      id: "0193a000-0000-7000-8000-000000000001",
      vendorId: "0193a000-0000-7000-8000-000000000002",
      role: "owner",
      locationIds: [],
      vendorStatus: "approved",
      via: "portal",
    };
    for (const [name, input] of [
      ["getVendorEarnings", { actor, period }],
      ["getVendorStatement", { actor, period, format: "json" }],
      ["listVendorPayouts", { actor, period }],
    ] as const) {
      expect(wallet[name].input.safeParse(input).success, name).toBe(true);
      expect(
        wallet[name].input.safeParse({ ...input, timezone: "America/Vancouver" }).success,
        name,
      ).toBe(false);
    }
    // The zone comes from vendor-service, for the wallet alone and never over the web.
    const zone = RPC["vendor-service"].getVendorTimezone;
    expect(zone.callers).toEqual(["wallet-payments-service"]);
    expect(zone.web).toBeUndefined();
  });

  it("vendor-portal lists page at most 50 and take the vendor from the actor (D-028)", () => {
    // The step-up codes are a short list (one per number, at most 50) with no pages.
    const lists = webFacing.filter(
      (def) =>
        def.web?.app === "vendor-portal" &&
        def.name.startsWith("list") &&
        def.id !== "auth-security-service.listStepUpCodes",
    );
    expect(lists.map((def) => def.id).sort()).toEqual([
      "catalogue-quotes-service.listImports",
      "catalogue-quotes-service.listVendorProducts",
      "catalogue-quotes-service.listVendorServices",
      "order-booking-service.listVendorBookings",
      "order-booking-service.listVendorOrders",
      "reviews-disputes-service.listVendorReviews",
      "wallet-payments-service.listVendorPayouts",
    ]);
    for (const def of lists) {
      const names = fieldsOf(def.input).map(([field]) => field);
      expect(names, def.id).toContain("actor");
      expect(names, def.id).not.toContain("vendorId");
      expect(def.web?.supplied, def.id).toContain("actor");
      const pageField = fieldsOf(def.input).find(([field]) => field === "page")?.[1];
      expect(pageField?.safeParse({ limit: 50 }).success, def.id).toBe(true);
      expect(pageField?.safeParse({ limit: 51 }).success, def.id).toBe(false);
    }
  });

  it("a paused or closed vendor keeps only its read routes for in-flight work and money owed (D-047)", () => {
    const inactive = webFacing.filter(
      (def) =>
        def.web?.proof.kind === "vendor_session" &&
        def.web.proof.vendorStatus === "approved_or_inactive",
    );
    expect(inactive.map((def) => def.id).sort()).toEqual([
      "order-booking-service.listVendorBookings",
      "order-booking-service.listVendorOrders",
      "wallet-payments-service.getVendorEarnings",
      "wallet-payments-service.getVendorStatement",
      "wallet-payments-service.listVendorPayouts",
    ]);
    for (const def of inactive) expect(def.kind, def.id).toBe("read");
  });

  it("no reply, alert or step-up code is issued, typed or shown any more (D-074, D-081 A2)", () => {
    const auth = RPC["auth-security-service"];
    expect(Object.keys(auth)).not.toContain("getStepUpCode");
    expect(fieldsOf(auth.issueActionCode.output).map(([field]) => field)).toEqual([
      "buttonToken",
      "expiresAt",
    ]);
    expect(fieldsOf(auth.verifyActionCode.input).map(([field]) => field)).not.toContain("code");
    expect(fieldsOf(auth.freeze.input).map(([field]) => field)).toEqual([
      "linkToken",
      "buttonToken",
    ]);
  });

  it("the vendor action link is used only by the gateway and returns an actor via link", () => {
    const auth = RPC["auth-security-service"];
    expect(auth.useVendorActionLink.exposure).toBe("internal");
    expect(auth.useVendorActionLink.sensitive).toContain("token");
    expect(auth.createVendorActionLink.sensitiveOutput).toContain("url");
    const proof = auth.resolveLink.web?.proof;
    expect(proof?.kind === "link" ? proof.purposes : []).toContain("vendor_action");
  });

  it("the secret-exposure check and the approval redemptions are never routable", () => {
    for (const name of [
      "checkSecretExposure",
      "redeemApproval",
      "redeemStaffApprovals",
      "verifyActionCode",
      "issueActionCode",
      "verifyStaffSession",
      "verifyVendorSession",
      "verifyApplicantSession",
      "verifyStepUp",
      "createVendorActionLink",
      "useVendorActionLink",
    ]) {
      expect(
        RPC["auth-security-service"][name as keyof (typeof RPC)["auth-security-service"]].exposure,
      ).toBe("internal");
    }
  });

  it("every write on a wallet or auth-security route is rate-limited strictly", () => {
    for (const def of webFacing) {
      if (def.kind !== "write") continue;
      if (def.service !== "wallet-payments-service" && def.service !== "auth-security-service")
        continue;
      expect(def.web?.rateLimit, def.id).toBe("strict");
    }
  });

  it("the full list of web-facing methods changes only on purpose", () => {
    const list = webFacing.map((def) => `${def.id} <- ${def.web?.app ?? ""}`).sort();
    expect(list).toMatchInlineSnapshot(`
      [
        "admin-service.assignReviewItem <- admin-portal",
        "admin-service.listReviewItems <- admin-portal",
        "admin-service.resolveReviewItem <- admin-portal",
        "auth-security-service.addEmail <- secure-pages",
        "auth-security-service.approveStaffAction <- admin-portal",
        "auth-security-service.cancelFactor <- secure-pages",
        "auth-security-service.confirmEmail <- secure-pages",
        "auth-security-service.finishEmailCode <- secure-pages",
        "auth-security-service.finishPasskeyCheck <- secure-pages",
        "auth-security-service.finishPasskeyRegistration <- secure-pages",
        "auth-security-service.freeze <- secure-pages",
        "auth-security-service.liftBlock <- admin-portal",
        "auth-security-service.listBlocks <- admin-portal",
        "auth-security-service.listStepUpCodes <- vendor-portal",
        "auth-security-service.removeFactor <- secure-pages",
        "auth-security-service.resolveLink <- secure-pages",
        "auth-security-service.setPin <- secure-pages",
        "auth-security-service.startEmailCode <- secure-pages",
        "auth-security-service.startFactorAdd <- secure-pages",
        "auth-security-service.startOtp <- secure-pages",
        "auth-security-service.startPasskeyCheck <- secure-pages",
        "auth-security-service.startPasskeyRegistration <- secure-pages",
        "auth-security-service.startPinReset <- secure-pages",
        "auth-security-service.unfreeze <- secure-pages",
        "auth-security-service.verifyOtp <- secure-pages",
        "auth-security-service.verifyPin <- secure-pages",
        "auth-security-service.verifyVaultPin <- secure-pages",
        "catalogue-quotes-service.addImportPage <- vendor-portal",
        "catalogue-quotes-service.addImportRows <- vendor-portal",
        "catalogue-quotes-service.bulkUpload <- vendor-portal",
        "catalogue-quotes-service.discardImport <- vendor-portal",
        "catalogue-quotes-service.getImport <- vendor-portal",
        "catalogue-quotes-service.getProductImages <- vendor-portal",
        "catalogue-quotes-service.getVendorProduct <- vendor-portal",
        "catalogue-quotes-service.getVendorService <- vendor-portal",
        "catalogue-quotes-service.listImports <- vendor-portal",
        "catalogue-quotes-service.listVendorProducts <- vendor-portal",
        "catalogue-quotes-service.listVendorServices <- vendor-portal",
        "catalogue-quotes-service.publishImport <- vendor-portal",
        "catalogue-quotes-service.saveImportItem <- vendor-portal",
        "catalogue-quotes-service.setProductStock <- vendor-portal",
        "catalogue-quotes-service.startImport <- vendor-portal",
        "catalogue-quotes-service.submitQuote <- vendor-portal",
        "catalogue-quotes-service.uploadProductImage <- vendor-portal",
        "catalogue-quotes-service.upsertProduct <- vendor-portal",
        "catalogue-quotes-service.upsertService <- vendor-portal",
        "mcp-connector-service.listClients <- secure-pages",
        "mcp-connector-service.unlinkClient <- secure-pages",
        "notification-service.deletePushSubscription <- vendor-portal",
        "notification-service.getPreferences <- vendor-portal",
        "notification-service.savePushSubscription <- vendor-portal",
        "notification-service.setPreference <- vendor-portal",
        "order-booking-service.accept <- vendor-portal",
        "order-booking-service.answerFinalQuote <- secure-pages",
        "order-booking-service.decline <- vendor-portal",
        "order-booking-service.getFinalQuote <- secure-pages",
        "order-booking-service.getStatus <- secure-pages",
        "order-booking-service.listVendorBookings <- vendor-portal",
        "order-booking-service.listVendorOrders <- vendor-portal",
        "order-booking-service.markReady <- vendor-portal",
        "order-booking-service.proposeSubstitution <- vendor-portal",
        "order-booking-service.submitFinalQuote <- vendor-portal",
        "order-booking-service.updateBookingStatus <- vendor-portal",
        "order-booking-service.verifyPickupCode <- vendor-portal",
        "reviews-disputes-service.addDisputeMessage <- vendor-portal",
        "reviews-disputes-service.listVendorReviews <- vendor-portal",
        "reviews-disputes-service.replyToReview <- vendor-portal",
        "user-service.closeAccount <- secure-pages",
        "user-service.exportData <- secure-pages",
        "user-service.recordConsent <- secure-pages",
        "vendor-service.apply <- vendor-portal",
        "vendor-service.confirmStaffPhone <- vendor-portal",
        "vendor-service.getApplication <- vendor-portal",
        "vendor-service.getApplicationUploadUrl <- vendor-portal",
        "vendor-service.getDocumentFile <- vendor-portal",
        "vendor-service.getSetup <- vendor-portal",
        "vendor-service.getUploadUrl <- vendor-portal",
        "vendor-service.getVendor <- vendor-portal",
        "vendor-service.pauseLocation <- vendor-portal",
        "vendor-service.resumeLocation <- vendor-portal",
        "vendor-service.saveSetup <- vendor-portal",
        "vendor-service.startStaffPhoneVerification <- vendor-portal",
        "vendor-service.updateProfile <- vendor-portal",
        "vendor-service.uploadApplicationDocument <- vendor-portal",
        "vendor-service.uploadDocument <- vendor-portal",
        "wallet-payments-service.closeWallet <- secure-pages",
        "wallet-payments-service.createConnectOnboardingLink <- vendor-portal",
        "wallet-payments-service.createTopUpLink <- secure-pages",
        "wallet-payments-service.getCheckoutUrl <- secure-pages",
        "wallet-payments-service.getPaymentSession <- secure-pages",
        "wallet-payments-service.getPayoutSetup <- vendor-portal",
        "wallet-payments-service.getVault <- secure-pages",
        "wallet-payments-service.getVendorEarnings <- vendor-portal",
        "wallet-payments-service.getVendorStatement <- vendor-portal",
        "wallet-payments-service.listCards <- secure-pages",
        "wallet-payments-service.listVendorPayouts <- vendor-portal",
        "wallet-payments-service.removeCard <- secure-pages",
        "wallet-payments-service.setDefaultCard <- secure-pages",
        "wallet-payments-service.startCardSetup <- secure-pages",
      ]
    `);
  });
});

describe("what a page gets back, and the web API's shape (D-080)", () => {
  it("a page gets only output fields, and never the URL of a link our code texts", () => {
    for (const def of ALL_METHODS) {
      const page = def.web?.pageOutput;
      if (page === undefined) continue;
      const output = def.output instanceof z.ZodObject ? Object.keys(def.output.shape) : [];
      for (const field of page) expect(output, def.id).toContain(field);
    }
    const reset = RPC["auth-security-service"].startPinReset.web;
    expect(reset?.pageOutput).toEqual(["expiresAt"]);
    expect(RPC["auth-security-service"].resolveLink.web?.pageOutput).not.toContain("userId");
    for (const def of ALL_METHODS) {
      if (def.web === undefined || !def.sensitiveOutput.includes("url")) continue;
      expect(def.web.pageOutput ?? [], `${def.id} hands a texted link to a browser`).not.toContain(
        "url",
      );
      expect(def.web.pageOutput, def.id).toBeDefined();
    }
  });

  it("the web API names one POST path per web-facing method and distinct proof headers", () => {
    expect(WEB_API.method).toBe("POST");
    const headers = Object.values(WEB_API.headers);
    expect(new Set(headers).size).toBe(headers.length);
    for (const header of headers) expect(header).toBe(header.toLowerCase());
    const paths = ALL_METHODS.filter((def) => def.web !== undefined).map(webPath);
    expect(new Set(paths).size).toBe(paths.length);
    expect(webPath(RPC["wallet-payments-service"].getCheckoutUrl)).toBe(
      "/api/wallet-payments-service/getCheckoutUrl",
    );
  });

  it("the embedded pay page gets a client secret only through a pay_link, Turnstile and the strict limit (D-152)", () => {
    const session = RPC["wallet-payments-service"].getPaymentSession;
    expect(session.kind).toBe("read");
    expect(session.callers).toEqual([]);
    expect(session.web?.proof).toEqual({ kind: "link", purposes: ["pay_link"] });
    expect(session.web?.turnstile).toBe(true);
    expect(session.web?.rateLimit).toBe("strict");
    expect([...(session.web?.supplied ?? [])].sort()).toEqual(["refId", "refType", "userId"]);
    expect(session.sensitiveOutput).toEqual(["clientSecret"]);
    expect([...session.errors].sort()).toEqual([
      "CONFLICT",
      "FORBIDDEN",
      "LINK_EXPIRED",
      "NOT_FOUND",
    ]);
    expect(WALLET_ENTRYPOINTS.SecurePagesApi.methods).toContain("getPaymentSession");
    expect(Object.keys((session.output as z.ZodObject).shape).sort()).toEqual([
      "amountCents",
      "clientSecret",
      "expiresAt",
    ]);
  });

  it("the payment link our code texts is a sensitive output; getCheckoutUrl and the wallet's old pieces are deprecated (D-152, D-156)", () => {
    const wallet = RPC["wallet-payments-service"];
    expect(wallet.createPaymentLink.sensitiveOutput).toEqual(["url"]);
    expect(wallet.createPaymentLink.exposure).toBe("internal");
    const deprecated = ALL_METHODS.filter((def) => def.deprecated !== undefined).map(
      (def) => def.id,
    );
    expect(deprecated.sort()).toEqual([
      // D-194: uploads go to vendor-service through its R2 binding; the presigned URLs never came.
      "vendor-service.getApplicationUploadUrl",
      "vendor-service.getUploadUrl",
      "wallet-payments-service.closeWallet",
      "wallet-payments-service.createTopUpLink",
      "wallet-payments-service.getBalance",
      "wallet-payments-service.getCheckoutUrl",
    ]);
    expect(wallet.getCheckoutUrl.deprecated).toEqual({
      since: "2026-12-05",
      use: "getPaymentSession",
    });
    for (const def of ALL_METHODS) {
      if (def.deprecated === undefined) continue;
      expect(def.deprecated.since, def.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // A method going with nothing in its place names none, and says why in its note.
      if (def.deprecated.use === undefined) {
        expect(def.note, `${def.id}: say why it goes`).toMatch(/D-\d{3}/);
        continue;
      }
      const successor = ALL_METHODS.find(
        (other) => other.service === def.service && other.name === def.deprecated?.use,
      );
      expect(successor, `${def.id}: its successor must exist`).toBeDefined();
      expect(successor?.deprecated, `${def.id}: its successor is not deprecated`).toBeUndefined();
    }
  });

  it("the short tracking link is internal, for agent-orchestrator alone, and its URL is sensitive (D-153)", () => {
    const track = RPC["order-booking-service"].getTrackLink;
    expect(track.exposure).toBe("internal");
    expect(track.callers).toEqual(["agent-orchestrator"]);
    expect(track.kind).toBe("write");
    expect(track.idempotency).toBe("key");
    expect(track.sensitiveOutput).toEqual(["url"]);
  });

  it("staff and applicant session checks return the email the gateway needs (D-080)", () => {
    const auth = RPC["auth-security-service"];
    expect(Object.keys((auth.verifyStaffSession.output as z.ZodObject).shape)).toContain("email");
    expect(Object.keys((auth.verifyApplicantSession.output as z.ZodObject).shape).sort()).toEqual([
      "authUserId",
      "email",
      "twoFactorAt",
    ]);
    expect(auth.verifyApplicantSession.sensitive).toEqual(["jwt"]);
  });
});

describe("the allowed-caller tables of wallet-payments and auth-security", () => {
  const callers = (def: MethodDef): string[] => [...def.callers].sort();
  const wallet = RPC["wallet-payments-service"];
  const auth = RPC["auth-security-service"];

  it("wallet: services/wallet-payments-service/CLAUDE.md", () => {
    for (const name of ["hold", "capture", "release", "createPaymentLink"] as const) {
      expect(callers(wallet[name]), name).toEqual(["order-booking-service"]);
    }
    expect(callers(wallet.refund)).toEqual(["admin-service", "order-booking-service"]);
    expect(callers(wallet.runPayouts)).toEqual(["admin-service"]);
    expect(callers(wallet.getLedger)).toEqual(["admin-service"]);
    expect(callers(wallet.getBalance)).toEqual([
      "admin-service",
      "agent-orchestrator",
      "mcp-connector-service",
      "order-booking-service",
      "user-service",
    ]);
    expect(callers(wallet.createTopUpLink)).toEqual([
      "agent-orchestrator",
      "mcp-connector-service",
    ]);
    expect(callers(wallet.createConnectOnboardingLink)).toEqual([]);
    expect(callers(wallet.getPayoutSetup)).toEqual([]);
    expect(callers(wallet.closeWallet)).toEqual(["admin-service", "user-service"]);
    expect(callers(wallet.createVaultLink)).toEqual(["agent-orchestrator"]);
    expect(callers(wallet.getDefaultCard)).toEqual(["order-booking-service"]);
  });

  it("the agent and the MCP connector reach only getBalance, createTopUpLink and createVaultLink on the wallet", () => {
    for (const def of Object.values(wallet)) {
      const reachable =
        def.callers.includes("agent-orchestrator") || def.callers.includes("mcp-connector-service");
      expect(reachable, def.id).toBe(
        ["getBalance", "createTopUpLink", "createVaultLink"].includes(def.name),
      );
    }
    expect(callers(wallet.createVaultLink)).not.toContain("mcp-connector-service");
  });

  it("auth-security: services/auth-security-service/CLAUDE.md", () => {
    expect(callers(auth.getSpendAllowance)).toEqual(["order-booking-service"]);
    expect(callers(auth.redeemApproval)).toEqual(["wallet-payments-service"]);
    expect(callers(auth.redeemVaultPass)).toEqual(["wallet-payments-service"]);
    expect(callers(auth.redeemStaffApprovals)).toEqual(["wallet-payments-service"]);
    expect(callers(auth.checkSecretExposure)).toEqual([
      "mcp-connector-service",
      "messaging-gateway",
    ]);
    expect(callers(auth.verifyActionCode)).toEqual(["agent-orchestrator"]);
    expect(callers(auth.issueActionCode)).toEqual(["agent-orchestrator", "notification-service"]);
    expect(callers(auth.getCommandPolicy)).toEqual(["agent-orchestrator"]);
    expect(callers(auth.recordCommandSignal)).toEqual(["agent-orchestrator"]);
    expect(callers(auth.verifyStaffSession)).toEqual(["api-gateway"]);
    expect(callers(auth.verifyVendorSession)).toEqual(["api-gateway"]);
    expect(callers(auth.verifyApplicantSession)).toEqual(["api-gateway"]);
    expect(callers(auth.verifyStepUp)).toEqual(["wallet-payments-service"]);
    expect(callers(auth.createVendorActionLink)).toEqual([
      "notification-service",
      "order-booking-service",
      "vendor-service",
    ]);
    expect(callers(auth.useVendorActionLink)).toEqual(["api-gateway"]);
    expect(callers(auth.requireReverification)).toEqual([
      "admin-service",
      "wallet-payments-service",
    ]);
    expect(callers(auth.startOtp)).toEqual(["vendor-service"]);
    expect(callers(auth.verifyOtp)).toEqual(["vendor-service"]);
    expect(callers(auth.freeze)).toEqual(["agent-orchestrator"]);
    expect(callers(auth.startPinReset)).toEqual(["agent-orchestrator"]);
    for (const name of [
      "resolveLink",
      "setPin",
      "verifyPin",
      "verifyVaultPin",
      "approveStaffAction",
      "listBlocks",
      "liftBlock",
      "unfreeze",
      "listStepUpCodes",
    ] as const) {
      expect(callers(auth[name]), `${name} is reached only through api-gateway`).toEqual([]);
      expect(auth[name].exposure).toBe("web-facing");
    }
  });

  it("wallet entrypoints follow docs/AUTH.md §6: no money method where the agent or MCP binds", () => {
    const methods: Record<string, MethodDef> = wallet;
    const placed = new Set<string>();
    for (const [name, entrypoint] of Object.entries(WALLET_ENTRYPOINTS)) {
      const boundBy: readonly string[] = entrypoint.boundBy;
      for (const method of entrypoint.methods) {
        placed.add(method);
        const def = methods[method];
        expect(def, `${name}.${method}`).toBeDefined();
        if (def === undefined) continue;
        for (const caller of boundBy) {
          // A caller may bind an entrypoint only for methods it is allowed to call.
          const allowed =
            caller === "api-gateway"
              ? def.web !== undefined
              : (def.callers as readonly string[]).includes(caller);
          expect(allowed, `${caller} binds ${name} but may not call ${method}`).toBe(true);
        }
      }
      if (boundBy.includes("agent-orchestrator") || boundBy.includes("mcp-connector-service")) {
        for (const method of entrypoint.methods) {
          expect(
            (WALLET_MONEY_METHODS as readonly string[]).includes(method),
            `${name} exposes ${method} to the agent`,
          ).toBe(false);
        }
      }
    }
    for (const name of Object.keys(methods))
      expect(placed.has(name), `${name} is on no entrypoint`).toBe(true);
  });

  it("only auth-security publishes pin.*, auth.* and security.block_*; only the wallet publishes money events", () => {
    for (const def of ALL_EVENTS) {
      if (/^(pin|auth)\.|^security\.block_/.test(def.type))
        expect(def.producers, def.type).toEqual(["auth-security-service"]);
      if (/^(payment|hold|refund|payout|chargeback)\.|^wallet\./.test(def.type)) {
        expect(def.producers, def.type).toEqual(["wallet-payments-service"]);
      }
    }
  });

  it("r2-backup's erase entrypoints are what the binding allow-list enforces (D-061)", () => {
    const allowFile = fileURLToPath(
      new URL("../../../infra/bindings/allow-list.json", import.meta.url),
    );
    const allow = JSON.parse(readFileSync(allowFile, "utf8")) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const contract = Object.fromEntries(
      Object.entries(BACKUP_ENTRYPOINTS).map(([name, entrypoint]) => [
        name,
        [...entrypoint.boundBy].sort(),
      ]),
    );
    expect(allow.guarded["r2-backup"]).toEqual(contract);
    // Each entrypoint is bound by the one service that owns those originals, and no other.
    expect(BACKUP_ENTRYPOINTS.DocsCopiesApi.boundBy).toEqual(["vendor-service"]);
    expect(BACKUP_ENTRYPOINTS.EvidenceCopiesApi.boundBy).toEqual(["reviews-disputes-service"]);
  });

  it("notification-service's emailed-code entrypoint is what the binding allow-list enforces (D-094 item 4)", () => {
    const allowFile = fileURLToPath(
      new URL("../../../infra/bindings/allow-list.json", import.meta.url),
    );
    const allow = JSON.parse(readFileSync(allowFile, "utf8")) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    // The emailed-code entrypoint is the contract's, bound only by sendSecurityCode's callers; the
    // portal's VendorPortalApi only by api-gateway (step 17, D-181).
    expect(allow.guarded["notification-service"]).toEqual({
      [NOTIFICATION_SECURITY_ENTRYPOINT]: [...notificationMethods.sendSecurityCode.callers].sort(),
      VendorPortalApi: ["api-gateway"],
    });
    // Every method on it (the emailed code, and the email-confirm link, D-096 item 1) has exactly
    // that one caller, and its address-bearing fields are never logged.
    for (const def of [
      notificationMethods.sendSecurityCode,
      notificationMethods.sendEmailConfirm,
    ]) {
      expect(def.callers, def.id).toEqual(["auth-security-service"]);
      expect(def.web, def.id).toBeUndefined();
    }
    expect(notificationMethods.sendEmailConfirm.sensitive).toEqual(["confirmUrl", "addressHash"]);
  });

  it("messaging-gateway's texted-code entrypoint is bound by auth-security alone (D-142 item 1)", () => {
    const allowFile = fileURLToPath(
      new URL("../../../infra/bindings/allow-list.json", import.meta.url),
    );
    const allow = JSON.parse(readFileSync(allowFile, "utf8")) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const def = messagingGatewayMethods.sendOneTimeCode;
    expect(def.callers).toEqual(["auth-security-service"]);
    expect(def.web).toBeUndefined();
    expect(allow.guarded["messaging-gateway"]?.[MESSAGING_CODE_ENTRYPOINT]).toEqual([
      ...def.callers,
    ]);
    // The code is its only variable: no free text can ride along with it.
    expect(
      fieldsOf(def.input)
        .map(([field]) => field)
        .sort(),
    ).toEqual(["code", "idempotencyKey", "locale", "phoneE164", "purpose"]);
    expect(def.sensitive).toEqual(["phoneE164", "code"]);
  });

  it("user-service's address entrypoint is what the binding allow-list enforces (D-095 item 1)", () => {
    const allowFile = fileURLToPath(
      new URL("../../../infra/bindings/allow-list.json", import.meta.url),
    );
    const allow = JSON.parse(readFileSync(allowFile, "utf8")) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    // auth-security's row, notification-service's (D-096 item 8) and api-gateway's web entrypoint
    // (WEB_ENTRYPOINT, D-096 item 9), nothing else.
    expect(allow.guarded["user-service"]).toEqual({
      [USER_AGENT_ENTRYPOINT.name]: [...USER_AGENT_ENTRYPOINT.boundBy],
      [USER_MESSAGING_ENTRYPOINT.name]: [...USER_MESSAGING_ENTRYPOINT.boundBy],
      [USER_ORDER_BOOKING_ENTRYPOINT.name]: [...USER_ORDER_BOOKING_ENTRYPOINT.boundBy],
      [USER_SECURITY_ENTRYPOINT]: ["auth-security-service"],
      [USER_NOTIFICATION_ENTRYPOINT]: ["notification-service"],
      [WEB_ENTRYPOINT["secure-pages"]]: ["api-gateway"],
    });
    expect(userServiceMethods.saveEmailAddress.callers).toEqual(["auth-security-service"]);
    expect(userServiceMethods.confirmEmailAddress.callers).toEqual(["auth-security-service"]);
    expect(userServiceMethods.removeEmailAddress.callers).toEqual(["auth-security-service"]);
    expect(userServiceMethods.getSecurityEmail.callers).toEqual(["notification-service"]);
    // The address is sensitive: never in an error, a log or a trace.
    expect(userServiceMethods.saveEmailAddress.sensitive).toEqual(["email"]);
    expect(userServiceMethods.getSecurityEmail.sensitiveOutput).toEqual(["email"]);
    // The agent's entrypoint (D-128 item 2): only methods that list it, none web-facing, no address.
    for (const method of USER_AGENT_ENTRYPOINT.methods) {
      const def = userServiceMethods[method];
      expect(def.callers, method).toContain("agent-orchestrator");
      expect(def.web, method).toBeUndefined();
      expect(def.sensitive, method).toEqual([]);
      expect(def.sensitiveOutput, method).toEqual([]);
    }
    // order-booking's entrypoint (D-131 item 1): the courier's contact alone, name and phone only.
    expect(USER_ORDER_BOOKING_ENTRYPOINT).toEqual({
      name: "OrderBookingApi",
      boundBy: ["order-booking-service"],
      methods: ["getCourierContact", "getDeliveryAddress"],
    });
    expect(userServiceMethods.getCourierContact.callers).toEqual(["order-booking-service"]);
    expect(userServiceMethods.getDeliveryAddress.callers).toEqual(["order-booking-service"]);
    expect(userServiceMethods.getDeliveryAddress.web).toBeUndefined();
    // The one address alone (D-133): never a label, a default flag or the list.
    expect(Object.keys(userServiceMethods.getDeliveryAddress.output.shape).sort()).toEqual([
      "city",
      "country",
      "line1",
      "line2",
      "notes",
      "point",
      "postalCode",
      "province",
    ]);
    expect(userServiceMethods.getCourierContact.web).toBeUndefined();
    expect(Object.keys(userServiceMethods.getCourierContact.output.shape).sort()).toEqual([
      "firstName",
      "phoneE164",
    ]);
    // Never in the general profile the conversation model reads (D-096 item 8).
    expect(Object.keys(userServiceMethods.getById.output.shape)).not.toContain("email");
    // messaging-gateway's entrypoint (D-119 item 2): the number to erase alone, a read.
    expect(USER_MESSAGING_ENTRYPOINT).toEqual({
      name: "MessagingErasureApi",
      boundBy: ["messaging-gateway"],
      methods: ["getErasureTarget"],
    });
    const erasure = userServiceMethods.getErasureTarget;
    expect(erasure.kind).toBe("read");
    expect(erasure.callers).toEqual(["messaging-gateway"]);
    expect(erasure.web).toBeUndefined();
    expect(Object.keys(erasure.output.shape)).toEqual(["phoneE164"]);
    expect(erasure.sensitiveOutput).toEqual(["phoneE164"]);
    expect(erasure.errors).toEqual(["NOT_FOUND"]);
  });

  it("auth-security's AgentApi is what the binding allow-list enforces, and moves no money (D-128 item 2)", () => {
    const allowFile = fileURLToPath(
      new URL("../../../infra/bindings/allow-list.json", import.meta.url),
    );
    const allow = JSON.parse(readFileSync(allowFile, "utf8")) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const { name, boundBy, methods, linkPurposes } = AUTH_AGENT_ENTRYPOINT;
    expect(name).toBe("AgentApi");
    expect(allow.guarded["auth-security-service"]?.[name]).toEqual([...boundBy]);
    expect(boundBy).toEqual(["agent-orchestrator"]);
    expect([...methods].sort()).toEqual([
      "createSecureLink",
      "getCommandPolicy",
      "issueActionCode",
      "recordCommandSignal",
      "verifyActionCode",
    ]);
    // Each method lists the agent as a caller and is no web route.
    for (const method of methods) {
      const def = authSecurityMethods[method];
      expect(def.callers as readonly string[], method).toContain("agent-orchestrator");
      expect(def.web, method).toBeUndefined();
    }
    // The links it may ask for: the owner's five, each one its caller entry allows; none that
    // takes a payment, approves one or opens the Vault.
    expect([...linkPurposes].sort()).toEqual([
      "factor",
      "not_me",
      "pin_reset",
      "setup",
      "unfreeze",
    ]);
    for (const purpose of linkPurposes) {
      expect(SECURE_LINK_PURPOSES_BY_CALLER["agent-orchestrator"], purpose).toContain(purpose);
    }
    for (const money of [
      "pin_approve",
      "pay_link",
      "topup",
      "muse_link",
      "track",
      "vault",
    ] as const) {
      expect(linkPurposes as readonly string[], money).not.toContain(money);
    }
  });

  it("are what the binding allow-list enforces (infra/bindings/allow-list.json)", () => {
    const allowFile = fileURLToPath(
      new URL("../../../infra/bindings/allow-list.json", import.meta.url),
    );
    const allow = JSON.parse(readFileSync(allowFile, "utf8")) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const wallet = Object.fromEntries(
      Object.entries(WALLET_ENTRYPOINTS).map(([name, entrypoint]) => [
        name,
        [...entrypoint.boundBy].sort(),
      ]),
    );
    const listed = Object.fromEntries(
      Object.entries(allow.guarded["wallet-payments-service"] ?? {}).map(([name, binders]) => [
        name,
        [...binders].sort(),
      ]),
    );
    expect(listed).toEqual(wallet);
  });

  it("give every service Worker an inbox queue (D-057)", () => {
    const servicesFile = fileURLToPath(
      new URL("../../../infra/terraform/modules/platform/services.json", import.meta.url),
    );
    const services = JSON.parse(readFileSync(servicesFile, "utf8")) as string[];
    expect([...services].sort()).toEqual([...ServiceName.options].sort());
  });

  it("give every receiver of a PIN or money event a private lane from its only sender (D-058)", () => {
    // infra/terraform/modules/platform/private-lanes.json lists, per sensitive sender, the services
    // that receive the events only that sender may publish; Terraform makes one queue for each.
    const lanesFile = fileURLToPath(
      new URL("../../../infra/terraform/modules/platform/private-lanes.json", import.meta.url),
    );
    const lanes = JSON.parse(readFileSync(lanesFile, "utf8")) as Record<
      string,
      { sender: string; receivers: string[] }
    >;
    const sensitive = ["auth-security-service", "wallet-payments-service"];
    const expected = new Map(sensitive.map((sender) => [sender, new Set<string>()]));
    for (const def of ALL_EVENTS) {
      const only = def.producers.length === 1 ? def.producers[0] : undefined;
      if (only !== undefined && expected.has(only)) {
        for (const consumer of def.consumers) expected.get(only)?.add(consumer);
      }
    }
    const actual = new Map(
      Object.values(lanes)
        .filter((lane) => expected.has(lane.sender))
        .map((lane) => [lane.sender, new Set(lane.receivers)]),
    );
    expect(actual).toEqual(expected);
    // D-197 item 5: vendor-service's membership and status events reach auth-security only on
    // vendor-service's own lane (a staff row is a grant); its other consumers keep their inboxes.
    expect(Object.keys(lanes).sort()).toEqual(["auth-security", "vendor", "wallet"]);
    expect(lanes["vendor"]).toEqual({
      sender: "vendor-service",
      receivers: ["auth-security-service"],
    });
  });

  it("send a freeze to the wallet, on its own lane, and no other auth-security event (D-152 amendment, D-164)", () => {
    // The wallet closes a frozen customer's open pay links (its `queue`, which takes only
    // `security.block_set` from `wallet-payments-service-from-auth-security` and retries anything
    // else into its dead-letter queue), so no other auth-security event may be routed to it.
    const toWallet = Object.entries(authSecurityEvents)
      .filter(([, def]) => (def.consumers as readonly string[]).includes("wallet-payments-service"))
      .map(([type]) => type);
    expect(toWallet).toEqual(["security.block_set"]);
    const lanesFile = fileURLToPath(
      new URL("../../../infra/terraform/modules/platform/private-lanes.json", import.meta.url),
    );
    const lanes = JSON.parse(readFileSync(lanesFile, "utf8")) as Record<
      string,
      { sender: string; receivers: string[] }
    >;
    expect(lanes["auth-security"]?.receivers).toContain("wallet-payments-service");
  });
});
