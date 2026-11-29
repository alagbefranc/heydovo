import { z } from "zod";

/**
 * Prints a schema as one short line for the review tables, for example
 * `{ userId: Uuid, amountCents: PositiveCents, note?: string }`.
 * Named schemas (`.meta({ id })`) print as their name.
 */
type Json = Record<string, unknown>;

const isJson = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function print(node: unknown): string {
  if (!isJson(node)) return "unknown";
  if (typeof node["$ref"] === "string") return node["$ref"].split("/").pop() ?? "unknown";
  if ("const" in node) return JSON.stringify(node["const"]);
  if (Array.isArray(node["enum"]))
    return node["enum"].map((value) => JSON.stringify(value)).join(" | ");
  if (Array.isArray(node["anyOf"])) return node["anyOf"].map(print).join(" | ");
  if (Array.isArray(node["oneOf"])) return node["oneOf"].map(print).join(" | ");
  if (Array.isArray(node["allOf"])) return node["allOf"].map(print).join(" & ");
  const type = node["type"];
  if (Array.isArray(type))
    return (type as unknown[]).map((name) => print({ ...node, type: name })).join(" | ");
  if (type === "array") {
    const item = print(node["items"]);
    return item.includes(" ") ? `(${item})[]` : `${item}[]`;
  }
  if (type === "object") {
    const properties = node["properties"];
    if (isJson(properties)) {
      const required = new Set(
        Array.isArray(node["required"]) ? (node["required"] as string[]) : [],
      );
      const fields = Object.entries(properties).map(
        ([name, child]) => `${name}${required.has(name) ? "" : "?"}: ${print(child)}`,
      );
      return fields.length === 0 ? "{}" : `{ ${fields.join(", ")} }`;
    }
    return `Record<string, ${print(node["additionalProperties"])}>`;
  }
  if (type === "integer") return "int";
  if (typeof type === "string") return type;
  return "unknown";
}

/** `io: "input"` shows what a caller sends: a field with a default prints as optional. */
export function describeSchema(schema: z.ZodType): string {
  return print(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
}

/** Every property name and every named type a schema uses, at any depth. */
export function schemaVocabulary(schema: z.ZodType): { fields: Set<string>; named: Set<string> } {
  const fields = new Set<string>();
  const named = new Set<string>();
  const seen = new Set<unknown>();
  const root = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Json;
  const defs = isJson(root["$defs"]) ? root["$defs"] : {};

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isJson(node) || seen.has(node)) return;
    seen.add(node);
    if (typeof node["$ref"] === "string") {
      const name = node["$ref"].split("/").pop() ?? "";
      named.add(name);
      walk(defs[name]);
    }
    if (isJson(node["properties"])) {
      for (const [name, child] of Object.entries(node["properties"])) {
        fields.add(name);
        walk(child);
      }
    }
    for (const key of ["items", "anyOf", "oneOf", "allOf", "additionalProperties"]) walk(node[key]);
  };
  walk(root);
  return { fields, named };
}

/** A short, stable fingerprint of a schema's shape. A change detector, not a security hash. */
export function fingerprint(schema: z.ZodType, extra = ""): string {
  const input = JSON.stringify(z.toJSONSchema(schema, { unrepresentable: "any" })) + extra;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}
