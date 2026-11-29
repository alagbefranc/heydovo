import { z } from "zod";

import type { LinkPurpose, StaffRole, VendorStaffRole } from "../common/domain";
import type { KnownErrorCode } from "../common/errors";
import { CorrelationId } from "../common/primitives";
import type { ServiceName, WebApp } from "../common/services";
import type { ContractStatus, ShapeOrigin } from "../events/define";

/** Every call carries a correlationId. It travels beside the input, never inside it. */
export const RpcMeta = z.strictObject({ correlationId: CorrelationId });
export type RpcMeta = z.infer<typeof RpcMeta>;

/** What a web request must prove before api-gateway routes it. */
export type Proof =
  | { kind: "link"; purposes: readonly LinkPurpose[] }
  | { kind: "vendor_session"; roles: readonly VendorStaffRole[] }
  | { kind: "staff_session"; roles: readonly StaffRole[] };

/**
 * Present on a web-facing method. api-gateway routes only these.
 * `supplied` lists the input fields a browser can never send: `webInput` leaves them out. The
 * gateway fills them in from the verified proof (the token of a link, the user it belongs to, the
 * staff member of a session); one it cannot derive stays empty.
 */
export interface WebRoute {
  app: WebApp;
  proof: Proof;
  supplied: readonly string[];
  /** "strict" for auth, PIN, OTP and payment routes (services/api-gateway/CLAUDE.md). */
  rateLimit: "standard" | "strict";
}

export interface MethodSpec<
  Input extends z.ZodType = z.ZodType,
  Output extends z.ZodType = z.ZodType,
> {
  kind: "read" | "write";
  /**
   * How a repeated write stays safe. "key": the input carries `idempotencyKey` (the default for
   * writes). "token": a single-use token, code or approval in the input already makes it safe.
   */
  idempotency?: "key" | "token";
  /** Services allowed to call it directly. For wallet and auth-security this is the caller table. */
  callers: readonly ServiceName[];
  /** Omit for an internal method (the default). */
  web?: WebRoute;
  input: Input;
  output: Output;
  errors: readonly KnownErrorCode[];
  /** Input fields that must never be logged, stored or attached to an error. */
  sensitive?: readonly string[];
  /** Output fields that must never be logged or stored (a code, a token, a link that carries one). */
  sensitiveOutput?: readonly string[];
  shape: ShapeOrigin;
  /** An open question for the review table. */
  note?: string;
  status?: ContractStatus;
  version?: number;
}

export interface MethodDef<
  Input extends z.ZodType = z.ZodType,
  Output extends z.ZodType = z.ZodType,
> {
  service: ServiceName;
  name: string;
  /** `<service>.<name>`, for example "wallet-payments-service.hold". */
  id: string;
  version: number;
  status: ContractStatus;
  kind: "read" | "write";
  idempotency: "key" | "token" | "none";
  exposure: "internal" | "web-facing";
  callers: readonly ServiceName[];
  web: WebRoute | undefined;
  input: Input;
  output: Output;
  errors: readonly KnownErrorCode[];
  sensitive: readonly string[];
  sensitiveOutput: readonly string[];
  shape: ShapeOrigin;
  note: string | undefined;
}

type Defs<Specs extends Record<string, MethodSpec>> = {
  readonly [Name in keyof Specs & string]: MethodDef<Specs[Name]["input"], Specs[Name]["output"]>;
};

/**
 * Registers one service's RPC methods. Each method takes one input object and returns one output
 * object; where docs/CONTRACTS.md writes positional arguments, they are fields with the same names.
 */
export function defineMethods<const Specs extends Record<string, MethodSpec>>(
  service: ServiceName,
  specs: Specs,
): Defs<Specs> {
  const out: Record<string, MethodDef> = {};
  for (const [name, spec] of Object.entries(specs)) {
    out[name] = {
      service,
      name,
      id: `${service}.${name}`,
      version: spec.version ?? 1,
      status: spec.status ?? "draft",
      kind: spec.kind,
      idempotency: spec.kind === "read" ? "none" : (spec.idempotency ?? "key"),
      exposure: spec.web === undefined ? "internal" : "web-facing",
      callers: spec.callers,
      web: spec.web,
      input: spec.input,
      output: spec.output,
      errors: spec.errors,
      sensitive: spec.sensitive ?? [],
      sensitiveOutput: spec.sensitiveOutput ?? [],
      shape: spec.shape,
      note: spec.note,
    };
  }
  return out as Defs<Specs>;
}

/** The names of an input's fields, or none when the input is not a plain object schema. */
export function inputFields(def: MethodDef): string[] {
  return def.input instanceof z.ZodObject ? Object.keys(def.input.shape) : [];
}

/**
 * What a browser may send to a web-facing method: the input without the fields the gateway
 * supplies. api-gateway validates the request body with this, adds the supplied fields from the
 * verified proof, and the service then validates the whole input (cross-field rules included).
 */
export function webInput(def: MethodDef): z.ZodType {
  if (def.web === undefined) throw new Error(`${def.id} is internal: it has no web input`);
  if (!(def.input instanceof z.ZodObject))
    throw new Error(`${def.id}: the input must be an object`);
  const supplied = new Set(def.web.supplied);
  const shape: Record<string, z.ZodType> = {};
  for (const [field, schema] of Object.entries<z.ZodType>(def.input.shape)) {
    if (!supplied.has(field)) shape[field] = schema;
  }
  return z.strictObject(shape);
}

interface RouteOptions {
  supplied?: readonly string[];
  rateLimit?: "standard" | "strict";
}

// Short forms for the `web` field of a spec. Every secure-page route is an auth, PIN or payment
// route, so link routes are rate-limited strictly unless a spec says otherwise.
export const viaLink = (
  purposes: readonly LinkPurpose[],
  options: RouteOptions = {},
): WebRoute => ({
  app: "secure-pages",
  proof: { kind: "link", purposes },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "strict",
});

export const viaVendorSession = (
  roles: readonly VendorStaffRole[],
  options: RouteOptions = {},
): WebRoute => ({
  app: "vendor-portal",
  proof: { kind: "vendor_session", roles },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "standard",
});

export const viaStaffSession = (
  roles: readonly StaffRole[],
  options: RouteOptions = {},
): WebRoute => ({
  app: "admin-portal",
  proof: { kind: "staff_session", roles },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "standard",
});
