import { ALL_METHODS } from "@heydovo/contracts";
import type { MethodDef } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { bodyFor, makeWorld, routeOf } from "./helpers";
import type { RecordedCall } from "./helpers";
import { buildRoutes, ROUTES } from "../src/routes";

/**
 * The token rule (D-021, D-036; docs/CONTRACTS.md "Tokens"; BUILD_PLAN step 5 "Done when"): a link
 * token reaches only api-gateway and auth-security, and a session token only auth-security. The
 * wallet's proof-based methods (payout setup, statements, checkout, top-up, closing) take the
 * verified actor or user, never a token, so no service but auth-security receives one at all.
 */

const AUTH = "auth-security-service";

/** Fields of auth-security's inputs that carry the request's own credential. */
const CREDENTIAL_FIELDS = new Set(["token", "linkToken", "jwt", "staffJwt"]);

function credentialPlaces(input: unknown, secrets: readonly string[], path = ""): string[] {
  if (typeof input === "string") {
    return secrets.some((secret) => input.includes(secret)) ? [path || "(input)"] : [];
  }
  if (Array.isArray(input)) {
    return input.flatMap((item, i) => credentialPlaces(item, secrets, `${path}[${i}]`));
  }
  if (input !== null && typeof input === "object") {
    return Object.entries(input).flatMap(([key, value]) =>
      credentialPlaces(value, secrets, path ? `${path}.${key}` : key),
    );
  }
  return [];
}

describe("no session or link token reaches any service but auth-security", () => {
  it("over every web route, with its own credentials", async () => {
    const world = await makeWorld();
    const secrets: string[] = [];
    const calls: RecordedCall[] = [];
    for (const route of ROUTES.values()) {
      const headers = await world.credentialsFor(route);
      for (const [name, value] of Object.entries(headers)) {
        if (name === "x-link-token" || name === "cf-access-jwt-assertion") secrets.push(value);
        if (name === "authorization") secrets.push(value.replace(/^Bearer /, ""));
      }
      const before = world.calls().length;
      const response = await world.post(route, bodyFor(route), headers);
      expect(response.status, route.id).toBe(200);
      calls.push(...world.calls().slice(before));
    }

    expect(calls.length).toBeGreaterThan(ROUTES.size);
    for (const call of calls) {
      const places = credentialPlaces(call.input, secrets);
      if (call.service !== AUTH) {
        expect(places, `${call.service}.${call.method} received a token`).toEqual([]);
        expect(
          Object.keys(call.input as object).filter((key) => CREDENTIAL_FIELDS.has(key)),
          `${call.service}.${call.method}`,
        ).toEqual([]);
      } else {
        // At auth-security a credential sits only in the field made for it.
        for (const place of places) expect(CREDENTIAL_FIELDS.has(place), place).toBe(true);
      }
    }
    // The Access JWT is checked by the gateway itself and never forwarded, even to auth-security.
    const accessTokens = secrets.filter((secret) => secret.split(".")[0]?.startsWith("eyJ"));
    expect(accessTokens.length).toBeGreaterThan(0);
    for (const call of calls) expect(credentialPlaces(call.input, accessTokens)).toEqual([]);
  });

  it("the wallet receives no token at all, only the verified actor or user", async () => {
    const world = await makeWorld();
    for (const route of ROUTES.values()) {
      if (route.service !== "wallet-payments-service") continue;
      const response = await world.send(route);
      expect(response.status, route.id).toBe(200);
    }
    const wallet = world.calls().filter((call) => call.service === "wallet-payments-service");
    expect(wallet.map((call) => call.method).sort()).toEqual([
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
    for (const call of wallet) {
      const text = JSON.stringify(call.input);
      expect(text).not.toMatch(/lnk\d{5}x+/);
      expect(text).not.toMatch(/\w+\.payload\.signature/);
      expect(text).not.toMatch(/eyJ/);
    }
  });

  it("the session JWT goes to auth-security's session checks and staff methods only", async () => {
    const world = await makeWorld();
    const route = routeOf("auth-security-service.approveStaffAction");
    const response = await world.send(route);
    expect(response.status).toBe(200);
    const auth = world.calls().filter((call) => call.service === AUTH);
    expect(auth.map((call) => call.method)).toEqual(["verifyStaffSession", "approveStaffAction"]);
    // The staff session goes to auth-security unchanged (§20), which verifies it again.
    const jwt = (auth[0]?.input as { jwt: string }).jwt;
    expect(auth[1]?.input).toMatchObject({ staffJwt: jwt });
  });

  it("refuses a body that carries the request's own credential to another service", async () => {
    const world = await makeWorld();
    const route = routeOf("reviews-disputes-service.replyToReview");
    const headers = await world.credentialsFor(route);
    const jwt = (headers["authorization"] ?? "").replace("Bearer ", "");
    const response = await world.post(route, { ...bodyFor(route), text: `see ${jwt}` }, headers);
    expect(response.status).toBe(400);
    expect(world.serviceCalls()).toHaveLength(0);

    const linkRoute = routeOf("mcp-connector-service.unlinkClient");
    const linkHeaders = await world.credentialsFor(linkRoute);
    const token = linkHeaders["x-link-token"] ?? "";
    const refused = await world.post(
      linkRoute,
      { ...bodyFor(linkRoute), idempotencyKey: token.slice(0, 43) },
      linkHeaders,
    );
    expect(refused.status).toBe(400);
    expect(world.serviceCalls()).toHaveLength(0);
  });

  it("refuses the Access JWT pasted into a body", async () => {
    const world = await makeWorld();
    const route = routeOf("admin-service.resolveReviewItem");
    const headers = await world.credentialsFor(route);
    const access = headers["cf-access-jwt-assertion"] ?? "";
    expect(access.length).toBeGreaterThan(100);
    expect(access.length).toBeLessThan(1000);
    const response = await world.post(route, { ...bodyFor(route), resolution: access }, headers);
    expect(response.status).toBe(400);
    expect(world.serviceCalls()).toHaveLength(0);
  });

  it("refuses a staff session pasted into a field the browser sends to auth-security", async () => {
    const world = await makeWorld();
    const route = routeOf("auth-security-service.liftBlock");
    const headers = await world.credentialsFor(route);
    const jwt = (headers["authorization"] ?? "").replace("Bearer ", "");
    const response = await world.post(route, { ...bodyFor(route), reason: jwt }, headers);
    expect(response.status).toBe(400);
    expect(world.serviceCalls()).toHaveLength(0);
  });

  it("the route table refuses to give a token field to any service but auth-security", () => {
    const real = ALL_METHODS.find((def) => def.id === "wallet-payments-service.createTopUpLink");
    if (real?.web === undefined) throw new Error("fixture route missing");
    for (const field of ["token", "linkToken", "staffJwt"]) {
      const forged: MethodDef = {
        ...real,
        input: z.strictObject({ ...(real.input as z.ZodObject).shape, [field]: z.string() }),
        web: { ...real.web, supplied: [...real.web.supplied, field] },
      };
      expect(() => buildRoutes([forged]), field).toThrow(/goes only to auth-security/);
    }
  });

  it("the route table refuses resolveLink or startPinReset without a pageOutput (D-080)", () => {
    for (const id of ["auth-security-service.resolveLink", "auth-security-service.startPinReset"]) {
      const real = ALL_METHODS.find((def) => def.id === id);
      if (real?.web === undefined) throw new Error(`${id} missing`);
      const { pageOutput: _dropped, ...web } = real.web;
      expect(() => buildRoutes([{ ...real, web }]), id).toThrow(/needs a pageOutput/);
      expect(() => buildRoutes([{ ...real, web: { ...web, pageOutput: [] } }]), id).toThrow(
        /needs a pageOutput/,
      );
      expect(() => buildRoutes([real]), id).not.toThrow();
    }
  });

  it("the route table refuses a supplied field it does not know how to fill", () => {
    const real = ALL_METHODS.find((def) => def.id === "order-booking-service.accept");
    if (real?.web === undefined) throw new Error("fixture route missing");
    const forged: MethodDef = {
      ...real,
      input: z.strictObject({ ...(real.input as z.ZodObject).shape, ownerId: z.string() }),
      web: { ...real.web, supplied: [...real.web.supplied, "ownerId"] },
    };
    expect(() => buildRoutes([forged])).toThrow(/ownerId/);
  });
});
