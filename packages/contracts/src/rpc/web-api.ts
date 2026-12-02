import type { MethodDef } from "./define";

/**
 * The web API's shape (D-080): how the web apps call api-gateway, in one place so the apps and the
 * gateway cannot drift.
 * - Every route is `POST /api/<service>/<method>` with the names of this registry (only web-facing
 *   methods have one), and a JSON body: the method's `webInput`. Nothing travels in the URL.
 * - The proofs travel in headers: the secure page's link token, the Supabase session as a bearer
 *   token, the Cloudflare Access assertion (set by Access on the admin portal's requests; its
 *   server passes it on), and the Turnstile token where the route asks for one.
 * - `x-correlation-id` may carry a UUID; the answer always carries one.
 * - An error is the `ErrorBody` shape (common/errors.ts), with a code and a fixed message.
 */
export const WEB_API = {
  method: "POST",
  pathPrefix: "/api",
  contentType: "application/json",
  headers: {
    /** A secure page's link token (`LinkToken`). Only api-gateway and auth-security see it (D-021). */
    linkToken: "x-link-token",
    /** `Bearer <Supabase JWT>` for vendor, applicant and staff sessions. */
    session: "authorization",
    /** Cloudflare Access's JWT on admin requests. */
    accessAssertion: "cf-access-jwt-assertion",
    /** The Turnstile widget's token, on routes marked `turnstile`. */
    turnstile: "x-turnstile-token",
    correlationId: "x-correlation-id",
  },
  /** The scheme of the session header: `Authorization: Bearer <jwt>`. */
  sessionScheme: "Bearer",
} as const;

/** The path of a web-facing method, `/api/<service>/<method>`. */
export function webPath(def: Pick<MethodDef, "service" | "name">): string {
  return `${WEB_API.pathPrefix}/${def.service}/${def.name}`;
}
