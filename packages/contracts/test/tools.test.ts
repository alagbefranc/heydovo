import { describe, expect, it } from "vitest";
import { z } from "zod";

import { AGENT_TOOLS, toOpenAiFunction } from "../src/agent-tools";
import type { ToolDef, ToolGuard } from "../src/agent-tools/define";
import { RelayTool } from "../src/rpc/messaging-gateway";
import { TOOL_FIXTURES } from "./fixtures/tools";

const NAMES = [
  "get_profile",
  "save_onboarding_field",
  "send_setup_link",
  "search_products",
  "search_services",
  "get_delivery_quote",
  "create_order_draft",
  "update_order_draft",
  "create_booking_draft",
  "request_quote",
  "confirm_order",
  "confirm_booking",
  "get_balance",
  "create_topup_link",
  "show_vault",
  "track",
  "cancel",
  "switch_fulfilment",
  "open_dispute",
  "leave_review",
  "update_address",
  "set_language",
  "handoff_to_human",
];

const GUARDS: Record<ToolGuard, true> = {
  none: true,
  onboarding_only: true,
  verified_user: true,
  confirmation: true,
  own_orders: true,
  own_orders_cancel: true,
  before_vendor_accepts: true,
  completed_orders: true,
  always_allowed: true,
};

/** Fields the model must never supply: they come from the verified sender and from code. */
const FORBIDDEN = new Set([
  "userId",
  "phone",
  "phoneE164",
  "staffId",
  "actor",
  "approvalId",
  "pin",
  "otp",
  "idempotencyKey",
  "correlationId",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const fixtures: Record<string, { valid: readonly unknown[]; invalid: readonly unknown[] }> =
  TOOL_FIXTURES;
const tools: readonly ToolDef[] = Object.values(AGENT_TOOLS);

/** Every object node of a JSON schema, at any depth. */
function objectNodes(
  node: unknown,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    for (const child of node) objectNodes(child, out);
    return out;
  }
  if (!isRecord(node)) return out;
  if (node["type"] === "object" || "properties" in node) out.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && isRecord(value)) {
      for (const child of Object.values(value)) objectNodes(child, out);
    } else if (key === "items" || key === "anyOf") {
      objectNodes(value, out);
    }
  }
  return out;
}

/** Every property name of a zod schema, at any depth. */
function fieldNames(schema: unknown, out: string[] = []): string[] {
  if (schema instanceof z.ZodObject) {
    for (const [name, child] of Object.entries(schema.shape)) {
      out.push(name);
      fieldNames(child, out);
    }
  } else if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) {
    fieldNames(schema.unwrap(), out);
  } else if (schema instanceof z.ZodArray) {
    fieldNames(schema.element, out);
  } else if (schema instanceof z.ZodUnion) {
    for (const option of schema.options) fieldNames(option, out);
  }
  return out;
}

describe("the agent tools", () => {
  it("are exactly the 23 tools of docs/CONTRACTS.md", () => {
    expect(Object.keys(AGENT_TOOLS).sort()).toEqual([...NAMES].sort());
    for (const [name, def] of Object.entries(AGENT_TOOLS)) expect(def.name).toBe(name);
  });

  it("have fixtures only for tools that exist", () => {
    for (const name of Object.keys(fixtures)) expect(NAMES).toContain(name);
  });

  it("reach only getBalance, createTopUpLink and createVaultLink in the wallet (D-156)", () => {
    const wallet = tools
      .flatMap((def) => def.calls)
      .filter((call) => call.startsWith("wallet-payments-service."));
    expect(new Set(wallet)).toEqual(
      new Set([
        "wallet-payments-service.getBalance",
        "wallet-payments-service.createTopUpLink",
        "wallet-payments-service.createVaultLink",
      ]),
    );
  });
});

describe.each(tools.map((def) => [def.name, def] as const))("tool %s", (name, def) => {
  const examples = fixtures[name];

  it("has at least one valid and two invalid examples", () => {
    expect(examples, `no fixtures for ${name}`).toBeDefined();
    expect(examples?.valid.length).toBeGreaterThanOrEqual(1);
    expect(examples?.invalid.length).toBeGreaterThanOrEqual(2);
  });

  it("accepts every valid example and rejects every invalid one", () => {
    for (const example of examples?.valid ?? []) {
      expect(def.input.safeParse(example).error?.issues, `${name}: valid rejected`).toBeUndefined();
    }
    for (const example of examples?.invalid ?? []) {
      expect(
        def.input.safeParse(example).success,
        `${name}: accepted ${JSON.stringify(example)}`,
      ).toBe(false);
    }
  });

  it("takes a strict object", () => {
    expect(def.input).toBeInstanceOf(z.ZodObject);
    const valid = examples?.valid[0];
    if (isRecord(valid)) expect(def.input.safeParse({ ...valid, extra: 1 }).success).toBe(false);
  });

  it("gives OpenAI a strict schema at every depth", () => {
    const fn = toOpenAiFunction(def);
    expect(fn.strict).toBe(true);
    expect(fn.name).toBe(name);
    expect(fn.parameters["type"]).toBe("object");
    const nodes = objectNodes(fn.parameters);
    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(node["additionalProperties"], `${name}: additionalProperties`).toBe(false);
      const properties = isRecord(node["properties"]) ? Object.keys(node["properties"]) : [];
      const required = Array.isArray(node["required"]) ? (node["required"] as unknown[]) : [];
      for (const property of properties)
        expect(required, `${name}: ${property} is not required`).toContain(property);
    }
  });

  it("never lets the model supply an identity, a secret or a key", () => {
    for (const field of fieldNames(def.input))
      expect(FORBIDDEN.has(field), `${name}: forbidden field ${field}`).toBe(false);
  });

  it("calls only RPC methods or a published event", () => {
    expect(def.calls.length).toBeGreaterThan(0);
    for (const call of def.calls) {
      const ok =
        /^event:[a-z][a-z_]*\.[a-z][a-z_]*$/.test(call) || /^[a-z-]+\.[a-zA-Z]+$/.test(call);
      expect(ok, `${name}: ${call}`).toBe(true);
    }
  });

  it("has a known guard and a description", () => {
    expect(GUARDS[def.guard]).toBe(true);
    expect(def.description.length).toBeGreaterThan(10);
    expect(def.description.length).toBeLessThanOrEqual(200);
  });
});

describe("the model relay carries every tool", () => {
  it("each tool's OpenAI function fits messaging-gateway's RelayTool", () => {
    for (const def of Object.values(AGENT_TOOLS)) {
      const tool = { type: "function", function: toOpenAiFunction(def) };
      expect(RelayTool.safeParse(tool).success, def.name).toBe(true);
    }
  });
});

describe("what the model is told about an address (owner, 2026-12-05)", () => {
  it("the postal code's format is described, since strict mode drops the pattern", () => {
    const fn = toOpenAiFunction(AGENT_TOOLS.save_onboarding_field) as unknown as {
      parameters: {
        properties: {
          address: { anyOf: { properties?: Record<string, { description?: string }> }[] };
        };
      };
    };
    const address = fn.parameters.properties.address.anyOf.find((s) => s.properties !== undefined);
    expect(address?.properties?.["postalCode"]?.description).toContain("K1A 0B1");
  });

  it("the only descriptions inside any tool's parameters are the postal hint", () => {
    const found: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node !== null && typeof node === "object")
        for (const [key, value] of Object.entries(node)) {
          if (key === "description" && typeof value === "string") found.push(value);
          else walk(value);
        }
    };
    const withHint: string[] = [];
    for (const def of Object.values(AGENT_TOOLS)) {
      const before = found.length;
      walk(toOpenAiFunction(def).parameters);
      if (found.length > before) withHint.push(def.name);
    }
    expect(new Set(found)).toEqual(
      new Set(["Canadian postal code written like K1A 0B1 (with the space)"]),
    );
    expect(withHint.sort()).toEqual(["save_onboarding_field", "update_address"]);
  });
});
