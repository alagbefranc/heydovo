import { RPC } from "@heydovo/contracts";
import type { authSecurityMethods, ServiceName } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import type { z } from "zod";

import { AUTH_SERVICE, bindingName } from "./routes";
import type { BindingSpec, Route } from "./routes";

/**
 * Everything the gateway asks of other services, over Workers RPC through the packages/sdk client
 * (input and output validated against packages/contracts, `correlationId` beside the input, the
 * sdk's timeouts and retry rules). The gateway binds only each service's web entrypoint
 * (`SecurePagesApi`, `VendorPortalApi`, `AdminPortalApi`).
 */

type AuthMethods = typeof authSecurityMethods;
export type ResolvedLink = z.output<AuthMethods["resolveLink"]["output"]>;
export type VendorSession = z.output<AuthMethods["verifyVendorSession"]["output"]>;
export type StaffSession = z.output<AuthMethods["verifyStaffSession"]["output"]>;

/** An applicant's session (D-023: AAL2, a verified email, no vendor membership; D-080). */
export type ApplicantSession = z.output<AuthMethods["verifyApplicantSession"]["output"]>;

export interface Upstream {
  resolveLink(token: string, correlationId: string): Promise<ResolvedLink>;
  verifyVendorSession(jwt: string, correlationId: string): Promise<VendorSession>;
  verifyStaffSession(jwt: string, correlationId: string): Promise<StaffSession>;
  verifyApplicantSession(jwt: string, correlationId: string): Promise<ApplicantSession>;
  /** Calls the route's method with the full input (the body plus the supplied fields). */
  call(route: Route, input: Record<string, unknown>, correlationId: string): Promise<unknown>;
}

type AnyClient = Record<
  string,
  (input: unknown, options: { correlationId: string }) => Promise<unknown>
>;

export function createUpstream(
  bindings: readonly BindingSpec[],
  env: Record<string, unknown>,
): Upstream {
  const clients = new Map<string, AnyClient>();
  for (const spec of bindings) {
    const methods = RPC[spec.service as keyof typeof RPC];
    const client = createRpcClient(methods, env[spec.name] as RpcStub, {
      caller: "api-gateway",
      methods: spec.methods as never[],
    }) as unknown as AnyClient;
    clients.set(spec.name, client);
  }

  const method = (service: ServiceName, app: BindingSpec["app"], name: string) => {
    const fn = clients.get(bindingName(service, app))?.[name];
    if (fn === undefined) throw new Error(`no client for ${service}.${name} on ${app}`);
    return fn;
  };
  const resolve = method(AUTH_SERVICE, "secure-pages", "resolveLink");
  const vendorCheck = method(AUTH_SERVICE, "vendor-portal", "verifyVendorSession");
  const applicantCheck = method(AUTH_SERVICE, "vendor-portal", "verifyApplicantSession");
  const staffCheck = method(AUTH_SERVICE, "admin-portal", "verifyStaffSession");

  return {
    resolveLink: async (token, correlationId) =>
      (await resolve({ token }, { correlationId })) as ResolvedLink,
    verifyVendorSession: async (jwt, correlationId) =>
      (await vendorCheck({ jwt }, { correlationId })) as VendorSession,
    verifyStaffSession: async (jwt, correlationId) =>
      (await staffCheck({ jwt }, { correlationId })) as StaffSession,
    verifyApplicantSession: async (jwt, correlationId) =>
      (await applicantCheck({ jwt }, { correlationId })) as ApplicantSession,
    call: (route, input, correlationId) =>
      method(route.service, route.web.app, route.name)(input, { correlationId }),
  };
}
