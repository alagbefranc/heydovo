import { z } from "zod";

import type { LinkPurpose, StaffRole, VendorStaffRole } from "../common/domain";
import type { KnownErrorCode } from "../common/errors";
import { CorrelationId } from "../common/primitives";
import type { ServiceName, WebApp } from "../common/services";
import type { ContractStatus, ShapeOrigin } from "../events/define";

/** Every call carries a correlationId. It travels beside the input, never inside it. */
export const RpcMeta = z.strictObject({ correlationId: CorrelationId });
export type RpcMeta = z.infer<typeof RpcMeta>;

/**
 * What a web request must prove before api-gateway routes it (docs/AUTH.md).
 * - `link`: a secure-page link token, resolved by auth-security (purpose and expiry checked). With
 *   `stepUp: "otp"` the link must also have been confirmed with an OTP (AUTH.md §2 step-up).
 * - `vendor_session`: a Supabase JWT at AAL2 with vendor membership in `app_metadata`.
 *   `vendorStatus: "approved"` (the default) refuses a vendor that is not approved yet; `"any"`
 *   marks an onboarding route that also works while the application is under review (D-023);
 *   `"approved_or_inactive"` marks a read route a paused or closed vendor keeps, so it still sees
 *   its in-flight orders and the money owed to it (D-047).
 * - `applicant_session`: a Supabase JWT at AAL2 with a verified email and no vendor membership yet:
 *   only the sign-up routes (D-023), checked by auth-security's `verifyApplicantSession` (D-080).
 * - `staff_session`: the Zero Trust Access JWT plus a Supabase JWT at AAL2 with a staff role; the
 *   Access JWT's email must be the staff member's (`verifyStaffSession` returns it, D-080).
 */
export type Proof =
  | { kind: "link"; purposes: readonly LinkPurpose[]; stepUp?: "otp" }
  | {
      kind: "vendor_session";
      roles: readonly VendorStaffRole[];
      vendorStatus: "approved" | "any" | "approved_or_inactive";
      /** The session must show a 2FA within the last 10 minutes (docs/AUTH.md §4 step-up). */
      freshTwoFactor: boolean;
    }
  | { kind: "applicant_session" }
  | { kind: "staff_session"; roles: readonly StaffRole[]; freshTwoFactor: boolean };

/** The named entrypoint api-gateway binds on each service, one per web app (docs/AUTH.md §6). */
export const WEB_ENTRYPOINT: Record<WebApp, string> = {
  "secure-pages": "SecurePagesApi",
  "vendor-portal": "VendorPortalApi",
  "admin-portal": "AdminPortalApi",
};

/**
 * Present on a web-facing method. api-gateway routes only these.
 * `supplied` lists the input fields a browser can never send: `webInput` leaves them out. The
 * gateway fills them in from the verified proof (the user a link belongs to and the ref bound to
 * it, the verified actor of a session); one it cannot derive stays empty. A link token itself is
 * never passed on: only auth-security ever receives one (D-021).
 */
export interface WebRoute {
  app: WebApp;
  /** The entrypoint this route lands on, from `WEB_ENTRYPOINT`. */
  entrypoint: string;
  proof: Proof;
  supplied: readonly string[];
  /**
   * "strict" for auth, PIN, OTP and payment routes (services/api-gateway/CLAUDE.md); "signup" is
   * strict per IP and per email address as well (D-023).
   */
  rateLimit: "standard" | "strict" | "signup";
  /** api-gateway refuses the request without a valid Turnstile token (docs/SECURITY.md rule 4). */
  turnstile: boolean;
  /**
   * The only output fields the page gets back, when it may not see the whole output (the user, the
   * link id or the ref of `resolveLink`; the URL of a link our code texts, D-074, D-080). api-gateway
   * trims the method's output to these. Absent: the page gets the whole output.
   */
  pageOutput?: readonly string[];
}

export interface MethodSpec<
  Input extends z.ZodType = z.ZodType,
  Output extends z.ZodType = z.ZodType,
> {
  kind: "read" | "write";
  /**
   * How a repeated write stays safe. "key": the input carries `idempotencyKey` (the default for
   * writes). "token": a single-use token, code or approval in the input already makes it safe.
   * "counted": a PIN check on a link that is not single-use, whose every repeat is a new try,
   * checked and counted toward the lock, so a repeat is never free and no key may skip it
   * (verifyVaultPin, D-156 item 9).
   */
  idempotency?: "key" | "token" | "counted";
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
  /** A method kept only for callers still in flight: the date it was deprecated and its successor. */
  deprecated?: Deprecation;
}

/**
 * `since` is a calendar date (YYYY-MM-DD); `use` names the method that replaces it. A method going
 * with nothing in its place (D-156: the wallet's balance and closing) names none, and its note says why.
 */
export interface Deprecation {
  since: string;
  use?: string;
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
  idempotency: "key" | "token" | "counted" | "none";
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
  deprecated: Deprecation | undefined;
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
      deprecated: spec.deprecated,
    };
  }
  return out as Defs<Specs>;
}

/**
 * A method as Meta Muse's connector reaches it: the same method on the service's `McpApi`
 * entrypoint, internal, with mcp-connector-service as its only caller, at the same version, status
 * and deprecation. Spread it into a spec and narrow `input` or `output` there (docs/ALGORITHMS.md
 * §24). The plain method does not list the connector, so the shared client refuses to build a call
 * that skips the narrower shape.
 */
export function atMcpDoor<Input extends z.ZodType, Output extends z.ZodType>(
  def: MethodDef<Input, Output>,
): MethodSpec<Input, Output> {
  return {
    kind: def.kind,
    ...(def.idempotency === "none" ? {} : { idempotency: def.idempotency }),
    callers: ["mcp-connector-service"],
    input: def.input,
    output: def.output,
    errors: def.errors,
    sensitive: def.sensitive,
    sensitiveOutput: def.sensitiveOutput,
    shape: "designed",
    version: def.version,
    status: def.status,
    ...(def.deprecated === undefined ? {} : { deprecated: def.deprecated }),
  };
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
  pageOutput?: readonly string[];
  rateLimit?: WebRoute["rateLimit"];
  turnstile?: boolean;
}

// Short forms for the `web` field of a spec. Every secure-page route is an auth, PIN or payment
// route, so link routes are rate-limited strictly and need Turnstile unless a spec says otherwise.
export const viaLink = (
  purposes: readonly LinkPurpose[],
  options: RouteOptions & { stepUp?: "otp" } = {},
): WebRoute => ({
  app: "secure-pages",
  entrypoint: WEB_ENTRYPOINT["secure-pages"],
  proof:
    options.stepUp === undefined
      ? { kind: "link", purposes }
      : { kind: "link", purposes, stepUp: options.stepUp },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "strict",
  turnstile: options.turnstile ?? true,
  ...(options.pageOutput === undefined ? {} : { pageOutput: options.pageOutput }),
});

export const viaVendorSession = (
  roles: readonly VendorStaffRole[],
  options: RouteOptions & {
    vendorStatus?: "approved" | "any" | "approved_or_inactive";
    freshTwoFactor?: boolean;
  } = {},
): WebRoute => ({
  app: "vendor-portal",
  entrypoint: WEB_ENTRYPOINT["vendor-portal"],
  proof: {
    kind: "vendor_session",
    roles,
    vendorStatus: options.vendorStatus ?? "approved",
    freshTwoFactor: options.freshTwoFactor ?? false,
  },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "standard",
  turnstile: options.turnstile ?? false,
  ...(options.pageOutput === undefined ? {} : { pageOutput: options.pageOutput }),
});

/** Sign-up only (D-023): an AAL2 account with a verified email and no vendor yet. */
export const viaApplicantSession = (options: RouteOptions = {}): WebRoute => ({
  app: "vendor-portal",
  entrypoint: WEB_ENTRYPOINT["vendor-portal"],
  proof: { kind: "applicant_session" },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "signup",
  turnstile: options.turnstile ?? true,
  ...(options.pageOutput === undefined ? {} : { pageOutput: options.pageOutput }),
});

export const viaStaffSession = (
  roles: readonly StaffRole[],
  options: RouteOptions & { freshTwoFactor?: boolean } = {},
): WebRoute => ({
  app: "admin-portal",
  entrypoint: WEB_ENTRYPOINT["admin-portal"],
  proof: { kind: "staff_session", roles, freshTwoFactor: options.freshTwoFactor ?? false },
  supplied: options.supplied ?? [],
  rateLimit: options.rateLimit ?? "standard",
  turnstile: options.turnstile ?? false,
  ...(options.pageOutput === undefined ? {} : { pageOutput: options.pageOutput }),
});

/** The most items a vendor-portal list returns per page (D-028). */
export const VENDOR_PAGE_MAX = 50;

/** Cursor pagination for vendor-portal lists: at most 50 per page. */
export const VendorPageRequest = z.strictObject({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.int().min(1).max(VENDOR_PAGE_MAX).default(25),
});
