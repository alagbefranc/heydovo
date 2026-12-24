import { PRODUCT_IMAGE_MAX_BASE64 } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { bodyFor, errorOf, makeWorld, routeOf, TURNSTILE_OK } from "./helpers";
import { DEFAULT_MAX_BODY_BYTES } from "../src/routes";

/**
 * Body validation with the contracts' `webInput` (docs/SECURITY.md rule 2: zod at every boundary;
 * unknown fields rejected), before Turnstile and the proof check.
 */

const route = routeOf("catalogue-quotes-service.submitQuote");
const sensitiveRoute = routeOf("auth-security-service.verifyPin");

describe("a body the route's schema refuses", () => {
  it("an unknown field: 400 that never echoes the sender's key name, and nothing reaches a service", async () => {
    const world = await makeWorld();
    const response = await world.send(route, {
      body: { ...bodyFor(route), "<img src=x>discountCents": 100 },
    });
    expect(response.status).toBe(400);
    const error = await errorOf(response);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(error.details)).not.toContain("discountCents");
    expect(JSON.stringify(error.details)).toContain("Invalid");
    expect(world.calls()).toHaveLength(0);
  });

  it("a wrong type: 400, saying where and never echoing the value", async () => {
    const world = await makeWorld();
    const response = await world.send(route, {
      body: { ...bodyFor(route), amountCents: "4821-secret-value" },
    });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain("amountCents");
    expect(text).not.toContain("4821-secret-value");
  });

  it("a missing required field: 400", async () => {
    const world = await makeWorld();
    const { amountCents: _dropped, ...body } = bodyFor(route);
    const response = await world.send(route, { body });
    expect(response.status).toBe(400);
  });

  it.each([
    ["an array", "[]"],
    ["null", "null"],
    ["a string", '"hello"'],
    ["a number", "42"],
    ["broken JSON", '{"amountCents":'],
    ["invalid UTF-8", "�"],
  ])("%s instead of an object: 400", async (_label, raw) => {
    const world = await makeWorld();
    const headers = await world.credentialsFor(route);
    const response = await world.post(route, undefined, headers, { rawBody: raw });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).code).toBe("VALIDATION_FAILED");
    expect(world.calls()).toHaveLength(0);
  });

  it("a body that is not sent as JSON: 400", async () => {
    const world = await makeWorld();
    const headers = { ...(await world.credentialsFor(route)), "content-type": "text/plain" };
    const response = await world.post(route, bodyFor(route), headers);
    expect(response.status).toBe(400);
    expect(world.calls()).toHaveLength(0);
  });

  it("a body larger than the route allows: 400, read no further", async () => {
    const world = await makeWorld();
    const big = { ...bodyFor(route), note: "x".repeat(DEFAULT_MAX_BODY_BYTES) };
    const response = await world.send(route, { body: big });
    expect(response.status).toBe(400);
    expect(world.calls()).toHaveLength(0);
  });

  it("a catalogue file may be large (bulkUpload)", async () => {
    const world = await makeWorld();
    const upload = routeOf("catalogue-quotes-service.bulkUpload");
    const body = { ...bodyFor(upload), contentBase64: "QUJD".repeat(100_000) };
    const response = await world.send(upload, { body });
    expect(response.status).toBe(200);
  });

  it("a product photo of the size the contract allows is let through, and one over is not (D-209)", async () => {
    const world = await makeWorld();
    const upload = routeOf("catalogue-quotes-service.uploadProductImage");
    const photo = (length: number) => ({
      ...bodyFor(upload),
      contentType: "image/jpeg",
      contentBase64: `/9j/4AAQSkZJRgAB${"A".repeat(length - 16)}`,
    });
    const largest = await world.send(upload, { body: photo(PRODUCT_IMAGE_MAX_BASE64 - 4) });
    expect(largest.status).toBe(200);
    const before = world.calls().length;
    const over = await world.send(upload, { body: photo(PRODUCT_IMAGE_MAX_BASE64 + 80_000) });
    expect(over.status).toBe(400);
    expect((await errorOf(over)).code).toBe("VALIDATION_FAILED");
    expect(world.calls()).toHaveLength(before);
  });

  it("an empty body is an empty object, for routes that take nothing from the browser", async () => {
    const world = await makeWorld();
    const listClients = routeOf("mcp-connector-service.listClients");
    const headers = await world.credentialsFor(listClients, { purpose: "clients" });
    const response = await world.post(listClients, undefined, headers);
    expect(response.status).toBe(200);
  });
});

describe("nothing in the URL", () => {
  it("a query string is refused, so a token never travels in a URL", async () => {
    const world = await makeWorld();
    const headers = await world.credentialsFor(route);
    const response = await world.post(
      `${route.path}?token=${"A".repeat(43)}`,
      bodyFor(route),
      headers,
    );
    expect(response.status).toBe(400);
    expect(world.calls()).toHaveLength(0);
  });
});

describe("errors on auth, PIN, OTP, link and payment routes are generic (docs/AUTH.md §8)", () => {
  it("say no more than the code: one message, no details", async () => {
    const world = await makeWorld();
    const response = await world.send(sensitiveRoute, { body: { pin: "12", extra: true } });
    expect(response.status).toBe(400);
    const error = await errorOf(response);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.message).toBe("The request could not be completed");
    expect(error).not.toHaveProperty("details");
  });

  it("are the same message whatever the code", async () => {
    const world = await makeWorld();
    const messages = new Set<string>();
    const token = world.link({ purpose: "pin_approve" });
    world.links.set(token, "LINK_EXPIRED");
    const expired = await world.post(
      sensitiveRoute,
      { pin: "4821" },
      {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      },
    );
    messages.add((await errorOf(expired)).message);
    const refused = await world.send(sensitiveRoute, { turnstile: "rejected-token" });
    messages.add((await errorOf(refused)).message);
    const fake = world.fakes["AUTH_SECURITY_SECURE_PAGES"];
    fake?.failNext("verifyPin", { code: "PIN_INCORRECT" });
    const wrongPin = await errorOf(await world.send(sensitiveRoute));
    expect(wrongPin.code).toBe("PIN_INCORRECT");
    messages.add(wrongPin.message);
    expect([...messages]).toEqual(["The request could not be completed"]);
  });
});
