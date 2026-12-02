import { LinkToken, SessionJwt, WEB_API } from "@heydovo/contracts";
import type { WebRoute } from "@heydovo/contracts";

import type { AccessVerifier } from "./access";
import type { AppError } from "./lib/errors";
import { emailKey } from "./ratelimit";
import { refusal } from "./refusals";
import type { Route } from "./routes";
import type { Proven } from "./supplied";
import type { Upstream } from "./upstream";

/**
 * Checks what a route's proof demands (packages/contracts `Proof`, docs/AUTH.md §8) and returns
 * the verified identity. Every failure refuses the request; nothing here guesses or falls back.
 * - `link`: the token from `X-Link-Token`, resolved by auth-security (`resolveLink`: it checks the
 *   token, expiry and use); the gateway checks the purpose is one the route takes, the expiry again,
 *   for `stepUp: "otp"` that an OTP was verified on the link (D-021), and, when auth-security says
 *   the link needs an OTP (`otpRequired`: a privacy request, closing an account, the first spend
 *   after 90 days, a PIN exposure or a PIN reset, and unfreezing without a passkey that counts,
 *   D-093 item 2; AUTH.md §2), that it was verified, on every route
 *   but the ones that get there: `resolveLink`, `startOtp`, `verifyOtp`, and `freeze`, which must
 *   stay one tap ("That wasn't me" freezes at once, D-035).
 * - `vendor_session`: `Authorization: Bearer <Supabase JWT>`, verified by auth-security
 *   (`verifyVendorSession`: AAL2, membership, the vendor's status from vendor-service); the gateway
 *   checks the role, the route's vendor-status rule (D-047) and a fresh 2FA where asked (D-036).
 * - `applicant_session`: the same header, verified by auth-security (`verifyApplicantSession`:
 *   AAL2, a verified email, no vendor membership; D-023, D-080).
 * - `staff_session`: the Zero Trust Access JWT (checked here, src/access.ts) and the Supabase JWT,
 *   verified by auth-security (`verifyStaffSession`); then the role and a fresh 2FA where asked.
 *   The Access JWT's email must be the staff member's (`verifyStaffSession` returns it; trimmed and
 *   compared without case), so one person's Access sign-in never carries another's session (D-080).
 */

/** Link routes that work before a needed OTP: they are how the page gets one, or "That wasn't me". */
export const OTP_EXEMPT_ROUTES: ReadonlySet<string> = new Set([
  "auth-security-service.resolveLink",
  "auth-security-service.startOtp",
  "auth-security-service.verifyOtp",
  "auth-security-service.freeze",
]);

export const LINK_HEADER: string = WEB_API.headers.linkToken;
const SESSION_HEADER: string = WEB_API.headers.session;
const ACCESS_HEADER: string = WEB_API.headers.accessAssertion;
const BEARER = new RegExp(`^${WEB_API.sessionScheme} ([^\\s]+)$`);
export const TWO_FACTOR_FRESH_MS = 10 * 60_000;
/** How far in the future a 2FA time may be before it is not believed (clock skew). */
const TWO_FACTOR_SKEW_MS = 60_000;

export interface ProofDeps {
  upstream: Upstream;
  access: AccessVerifier;
  now: () => number;
}

const linkInvalid = (): AppError => refusal("LINK_INVALID");
const sessionInvalid = (): AppError => refusal("SESSION_INVALID");
const forbidden = (): AppError => refusal("FORBIDDEN");

/** The bearer token, if the header is exactly `Bearer <a well-formed JWT>`. */
function bearer(request: Request): string {
  const header = request.headers.get(SESSION_HEADER);
  const match = header === null ? null : BEARER.exec(header);
  const jwt = match?.[1];
  if (jwt === undefined || !SessionJwt.safeParse(jwt).success) throw sessionInvalid();
  return jwt;
}

/** The same sign-in email: trimmed, compared without case. False when either is missing. */
function sameEmail(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const left = a.trim().toLowerCase();
  return left !== "" && left === b.trim().toLowerCase();
}

function twoFactorIsFresh(twoFactorAt: string, now: number): boolean {
  const at = Date.parse(twoFactorAt);
  if (Number.isNaN(at)) return false;
  return at <= now + TWO_FACTOR_SKEW_MS && now - at <= TWO_FACTOR_FRESH_MS;
}

const VENDOR_STATUS_RULES = {
  approved: ["approved"],
  approved_or_inactive: ["approved", "paused", "closed"],
  any: null,
} as const;

export async function verifyProof(
  route: Route,
  request: Request,
  correlationId: string,
  deps: ProofDeps,
): Promise<Proven> {
  const proof = route.web.proof;
  switch (proof.kind) {
    case "link": {
      const token = request.headers.get(LINK_HEADER);
      if (token === null || !LinkToken.safeParse(token).success) throw linkInvalid();
      const link = await deps.upstream.resolveLink(token, correlationId);
      // Another purpose is answered like an unknown token: the page learns nothing about the link.
      if (!proof.purposes.includes(link.purpose)) throw linkInvalid();
      const expires = Date.parse(link.expiresAt);
      if (Number.isNaN(expires) || expires <= deps.now()) throw refusal("LINK_EXPIRED");
      const otpDone = link.otpVerifiedAt !== undefined;
      if (proof.stepUp === "otp" && !otpDone) throw refusal("OTP_REQUIRED");
      if (link.otpRequired && !otpDone && !OTP_EXEMPT_ROUTES.has(route.id)) {
        throw refusal("OTP_REQUIRED");
      }
      return { kind: "link", token, link };
    }

    case "vendor_session": {
      const jwt = bearer(request);
      const session = await deps.upstream.verifyVendorSession(jwt, correlationId);
      if (!proof.roles.includes(session.role)) throw forbidden();
      const statuses: readonly string[] | null = VENDOR_STATUS_RULES[proof.vendorStatus];
      if (statuses !== null && !statuses.includes(session.vendorStatus)) {
        throw refusal("VENDOR_NOT_APPROVED");
      }
      if (proof.freshTwoFactor && !twoFactorIsFresh(session.twoFactorAt, deps.now())) {
        throw refusal("TWO_FACTOR_REQUIRED");
      }
      return { kind: "vendor_session", jwt, session };
    }

    case "applicant_session": {
      const jwt = bearer(request);
      const applicant = await deps.upstream.verifyApplicantSession(jwt, correlationId);
      return { kind: "applicant_session", jwt, applicant };
    }

    case "staff_session": {
      // Access first: it is checked here, without asking auth-security anything.
      const accessToken = request.headers.get(ACCESS_HEADER);
      const access = await deps.access.verify(accessToken);
      const jwt = bearer(request);
      const session = await deps.upstream.verifyStaffSession(jwt, correlationId);
      if (!sameEmail(access.email, session.email)) throw refusal("UNAUTHENTICATED");
      if (!proof.roles.includes(session.role)) throw forbidden();
      if (proof.freshTwoFactor && !twoFactorIsFresh(session.twoFactorAt, deps.now())) {
        throw refusal("TWO_FACTOR_REQUIRED");
      }
      return { kind: "staff_session", jwt, accessToken: accessToken ?? "", access, session };
    }
  }
}

/** Who to count a request against once its proof is verified. */
export async function subjectOf(proven: Proven, rateLimit: WebRoute["rateLimit"]): Promise<string> {
  switch (proven.kind) {
    case "link":
      return `user:${proven.link.userId}`;
    case "vendor_session":
      return `auth:${proven.session.authUserId}`;
    case "staff_session":
      return `staff:${proven.session.staffId}`;
    case "applicant_session": {
      const email = proven.applicant.email.trim().toLowerCase();
      return rateLimit === "signup" && email !== ""
        ? `email:${await emailKey(email)}`
        : `auth:${proven.applicant.authUserId}`;
    }
  }
}
