import type { AccessClaims } from "./access";
import { AUTH_SERVICE, KNOWN_SUPPLIED, ROUTE_CONSTANTS } from "./routes";
import type { Route } from "./routes";
import type { ApplicantSession, ResolvedLink, StaffSession, VendorSession } from "./upstream";

/**
 * What a verified proof gives, and how the gateway fills a route's `supplied` fields from it
 * (packages/contracts `WebRoute`: identity always comes from the verified proof, never from the
 * request body; docs/AUTH.md §6). The browser can never send these fields: the body schema leaves
 * them out and the gateway refuses a body that has one.
 */

export type Proven =
  | { kind: "link"; token: string; link: ResolvedLink }
  | { kind: "vendor_session"; jwt: string; session: VendorSession }
  | {
      kind: "staff_session";
      jwt: string;
      accessToken: string;
      /** The verified Access claims, kept to match the Access email with the staff member (step 6). */
      access: AccessClaims;
      session: StaffSession;
    }
  | { kind: "applicant_session"; jwt: string; applicant: ApplicantSession };

/** The verified vendor actor (docs/AUTH.md §6). Its status comes from auth-security, never the token. */
export function vendorActor(session: VendorSession) {
  return {
    kind: "vendor" as const,
    id: session.staffId,
    vendorId: session.vendorId,
    role: session.role,
    locationIds: [...session.locationIds],
    vendorStatus: session.vendorStatus,
    via: "portal" as const,
  };
}

export function staffActor(session: StaffSession) {
  return {
    kind: "staff" as const,
    id: session.staffId,
    role: session.role,
    via: "admin_portal" as const,
  };
}

/** The value of one supplied field, or undefined to leave it empty. */
function valueOf(field: string, route: Route, proven: Proven): unknown {
  switch (proven.kind) {
    case "link": {
      const { link, token } = proven;
      const toAuth = route.service === AUTH_SERVICE;
      switch (field) {
        // The link token goes to auth-security alone (D-021); routes.ts refuses any other target.
        case "token":
        case "linkToken":
          return toAuth ? token : undefined;
        // At auth-security the token names the user; a route that takes either (startPinReset)
        // gets the token only.
        case "userId":
          return toAuth &&
            route.web.supplied.some((name) => name === "token" || name === "linkToken")
            ? undefined
            : link.userId;
        case "refType":
          return link.refType;
        case "refId":
          return link.refId;
        default:
          return undefined;
      }
    }
    case "vendor_session": {
      const { session } = proven;
      switch (field) {
        case "actor":
          return vendorActor(session);
        case "author":
          return { type: "vendor", actor: vendorActor(session) };
        case "vendorId":
          return session.vendorId;
        case "twoFactorAt":
          return session.twoFactorAt;
        default:
          return undefined;
      }
    }
    case "staff_session": {
      const { session, jwt } = proven;
      switch (field) {
        case "actor":
          return staffActor(session);
        case "author":
          return { type: "staff", actor: staffActor(session) };
        // The staff session goes to auth-security unchanged, and to no other service (§20).
        case "staffJwt":
          return route.service === AUTH_SERVICE ? jwt : undefined;
        case "twoFactorAt":
          return session.twoFactorAt;
        default:
          return undefined;
      }
    }
    case "applicant_session":
      return field === "authUserId" ? proven.applicant.authUserId : undefined;
  }
}

/** The supplied fields of a route, filled from the proof. Fields that stay empty are left out. */
export function supply(route: Route, proven: Proven): Record<string, unknown> {
  if (proven.kind !== route.web.proof.kind) throw new Error(`${route.id}: wrong proof kind`);
  const known = KNOWN_SUPPLIED[proven.kind];
  const constants = ROUTE_CONSTANTS[route.id] ?? {};
  const out: Record<string, unknown> = {};
  for (const field of route.web.supplied) {
    const value = Object.hasOwn(constants, field)
      ? constants[field]
      : known[field] === "fill"
        ? valueOf(field, route, proven)
        : undefined;
    if (value !== undefined) out[field] = value;
  }
  return out;
}

/**
 * The request's own credentials: the link token or the session JWT, and for staff the Access JWT.
 * The first two reach auth-security alone, in the fields made for them (D-021, D-036); the Access
 * JWT, checked by the gateway itself, reaches no service.
 */
export function credentialsOf(proven: Proven): string[] {
  if (proven.kind === "link") return [proven.token];
  if (proven.kind === "staff_session" && proven.accessToken !== "") {
    return [proven.jwt, proven.accessToken];
  }
  return [proven.jwt];
}
