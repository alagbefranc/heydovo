import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ALL_METHODS, ERROR_CODES, inputFields, ServiceName, webInput } from "../src";
import { RPC_FIXTURES } from "./fixtures";

const services = new Set<string>(ServiceName.options);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

describe.each(ALL_METHODS.map((def) => [def.id, def] as const))("method %s", (_id, def) => {
  const examples = RPC_FIXTURES[def.service]?.[def.name];

  it("has valid and invalid examples of its input and its output", () => {
    expect(examples, `no fixtures for ${def.id}`).toBeDefined();
    expect(examples?.input.valid.length).toBeGreaterThan(0);
    expect(examples?.input.invalid.length).toBeGreaterThan(0);
    expect(examples?.output.valid.length).toBeGreaterThan(0);
    expect(examples?.output.invalid.length).toBeGreaterThan(0);
  });

  it("accepts every valid example", () => {
    for (const example of examples?.input.valid ?? []) {
      expect(
        def.input.safeParse(example).error?.issues,
        `${def.id}: valid input rejected`,
      ).toBeUndefined();
    }
    for (const example of examples?.output.valid ?? []) {
      expect(
        def.output.safeParse(example).error?.issues,
        `${def.id}: valid output rejected`,
      ).toBeUndefined();
    }
  });

  it("rejects every invalid example", () => {
    for (const example of examples?.input.invalid ?? []) {
      expect(
        def.input.safeParse(example).success,
        `${def.id}: accepted input ${JSON.stringify(example)}`,
      ).toBe(false);
    }
    for (const example of examples?.output.invalid ?? []) {
      expect(
        def.output.safeParse(example).success,
        `${def.id}: accepted output ${JSON.stringify(example)}`,
      ).toBe(false);
    }
  });

  it("takes one object and rejects a field it does not know", () => {
    expect(def.input, `${def.id}: the input must be z.strictObject`).toBeInstanceOf(z.ZodObject);
    const valid = examples?.input.valid[0];
    if (isRecord(valid)) {
      expect(def.input.safeParse({ ...valid, unexpectedField: 1 }).success).toBe(false);
    }
  });

  it("is safe to repeat when it writes", () => {
    const fields = inputFields(def);
    if (def.kind === "read") {
      expect(def.idempotency).toBe("none");
    } else if (def.idempotency === "key") {
      expect(fields, `${def.id}: a write needs idempotencyKey`).toContain("idempotencyKey");
    } else if (def.idempotency === "counted") {
      // A PIN check whose every repeat is a new, counted try (D-156 item 9): no key to skip it.
      expect(fields, `${def.id}: a counted check takes no key`).not.toContain("idempotencyKey");
      expect(def.sensitive, `${def.id}: a counted check is a PIN`).toContain("pin");
    } else {
      // A single-use token, code or approval stands in for the key, and it is always sensitive.
      expect(
        def.sensitive.length,
        `${def.id}: name the single-use field in "sensitive"`,
      ).toBeGreaterThan(0);
    }
  });

  it("is well formed", () => {
    expect(def.name).toMatch(/^[a-z][A-Za-z]+$/);
    expect(services.has(def.service)).toBe(true);
    for (const caller of def.callers)
      expect(services.has(caller), `${def.id}: ${caller}`).toBe(true);
    for (const code of def.errors) expect(ERROR_CODES[code]).toBeDefined();
    const fields = inputFields(def);
    for (const field of def.sensitive)
      expect(fields, `${def.id}: unknown sensitive field`).toContain(field);
    expect(def.exposure).toBe(def.web === undefined ? "internal" : "web-facing");
    expect(
      def.callers.length + (def.web === undefined ? 0 : 1),
      `${def.id}: nobody may call it`,
    ).toBeGreaterThan(0);
  });

  it("never lets a browser send what the gateway supplies", () => {
    if (def.web === undefined) return;
    const fields = inputFields(def);
    for (const field of def.web.supplied)
      expect(fields, `${def.id}: supplied field not in the input`).toContain(field);
    const valid = examples?.input.valid[0];
    if (!isRecord(valid)) return;
    const fromBrowser = Object.fromEntries(
      Object.entries(valid).filter(([key]) => !def.web?.supplied.includes(key)),
    );
    expect(webInput(def).safeParse(fromBrowser).success).toBe(true);
    for (const field of def.web.supplied) {
      if (field in valid) {
        expect(webInput(def).safeParse({ ...fromBrowser, [field]: valid[field] }).success).toBe(
          false,
        );
      }
    }
  });
});

describe("the RPC registry", () => {
  it("has fixtures only for methods that exist", () => {
    const known = new Set(ALL_METHODS.map((def) => def.id));
    for (const [service, methods] of Object.entries(RPC_FIXTURES)) {
      for (const name of Object.keys(methods))
        expect(known.has(`${service}.${name}`), `${service}.${name}`).toBe(true);
    }
  });

  it("refuses a web input for an internal method", () => {
    const internal = ALL_METHODS.find((def) => def.web === undefined);
    if (internal !== undefined) expect(() => webInput(internal)).toThrow(/internal/);
  });
});

describe("setPin on a setup link whose PIN already exists (D-147)", () => {
  it("may answer the existing PIN's refusals, so the page shows the wrong-PIN or lock state", () => {
    const def = ALL_METHODS.find((m) => m.id === "auth-security-service.setPin");
    expect(def?.errors).toEqual(
      expect.arrayContaining(["PIN_INCORRECT", "PIN_LOCKED", "PIN_RESET_REQUIRED"]),
    );
  });
});
