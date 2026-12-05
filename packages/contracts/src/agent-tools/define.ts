import { z } from "zod";

import type { ContractStatus } from "../events/define";

/**
 * The guard the orchestrator enforces in code before a tool runs (docs/CONTRACTS.md, "Agent
 * tools"). The model never decides whether a guard is met.
 */
export type ToolGuard =
  | "none"
  | "onboarding_only"
  | "verified_user"
  /**
   * Summary shown in this conversation, same summaryHash, shown < 30 min ago, and the customer's own
   * latest message (after the summary) passes the consent check: a `confirm:<summaryHash>` button or
   * an obvious approval word, otherwise an isolated classifier that sees only the summary and that
   * message and must answer `approve` (docs/CONVERSATION.md §3). The PIN or checkout still follows.
   */
  | "confirmation"
  | "own_orders"
  /**
   * Own orders; the refund amount is shown first, then the customer's approval: the confirm button
   * for that message or an obvious approval word, matched in code. No classifier here: no PIN or
   * checkout follows a cancellation, so anything less clear is asked again in plain words. By SMS,
   * when the refund is less than what was paid, the reply must also carry the one-time code from
   * that message, checked in code (docs/ALGORITHMS.md §14).
   */
  | "own_orders_cancel"
  | "before_vendor_accepts"
  | "completed_orders"
  | "always_allowed";

export interface ToolSpec<Input extends z.ZodType = z.ZodType> {
  /** What the model is told the tool does. Plain words; never a rule the code must enforce. */
  description: string;
  /** The RPC methods it ends in (`<service>.<method>`), or `event:<type>` for a published event. */
  calls: readonly string[];
  guard: ToolGuard;
  /**
   * What the model supplies. Never a user id, a vendor staff id or an amount to charge: those come
   * from the verified sender and from the services. Every field is required; use `.nullable()` for
   * a field the model may leave empty (OpenAI strict mode has no optional fields).
   */
  input: Input;
  status?: ContractStatus;
}

export interface ToolDef<Name extends string = string, Input extends z.ZodType = z.ZodType> {
  name: Name;
  description: string;
  calls: readonly string[];
  guard: ToolGuard;
  input: Input;
  status: ContractStatus;
}

export function defineTools<const Specs extends Record<string, ToolSpec>>(
  specs: Specs,
): { readonly [Name in keyof Specs & string]: ToolDef<Name, Specs[Name]["input"]> } {
  const out: Record<string, ToolDef> = {};
  for (const [name, spec] of Object.entries(specs)) {
    out[name] = {
      name,
      description: spec.description,
      calls: spec.calls,
      guard: spec.guard,
      input: spec.input,
      status: spec.status ?? "draft",
    };
  }
  return out as { readonly [Name in keyof Specs & string]: ToolDef<Name, Specs[Name]["input"]> };
}

/** JSON Schema keywords that OpenAI strict mode is sure to accept. Everything else is dropped. */
const KEPT = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "description",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function strictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!KEPT.has(key)) continue;
    if (key === "properties" && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value)) properties[name] = strictSchema(child);
      out[key] = properties;
    } else if (key === "enum" || key === "required" || key === "const" || key === "type") {
      out[key] = value;
    } else {
      out[key] = strictSchema(value);
    }
  }
  return out;
}

export interface OpenAiFunction {
  name: string;
  description: string;
  strict: true;
  parameters: Record<string, unknown>;
}

/**
 * Descriptions written for the model, on a tool field whose format strict mode cannot carry (a
 * pattern is dropped). The only metadata the model sees: the shared schemas' ids and notes never
 * reach it.
 */
export const MODEL_HINTS = z.registry<{ description: string }>();

/**
 * The function definition to give OpenAI, in strict mode. Formats, patterns and ranges are left
 * out of it on purpose: the model's arguments are untrusted and are always validated again with
 * the tool's own zod schema (`def.input`) before anything is called.
 */
export function toOpenAiFunction(def: ToolDef): OpenAiFunction {
  const schema = z.toJSONSchema(def.input, { metadata: MODEL_HINTS });
  return {
    name: def.name,
    description: def.description,
    strict: true,
    parameters: strictSchema(schema) as Record<string, unknown>,
  };
}
