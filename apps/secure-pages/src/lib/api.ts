import type { RPC } from "@heydovo/contracts";
import type { z } from "zod";

import { TurnstileSilent } from "./turnstile";

/**
 * The secure pages' API client (services/api-gateway/CLAUDE.md "Web API"; packages/contracts
 * WEB_API, D-080). Every call is `POST /l/api/<service>/<method>` on this origin, which the Worker
 * passes to api-gateway over its service binding (src/worker/secure-worker.ts). The link token
 * travels only in its header, never in a URL or a body; each call solves a fresh Turnstile token
 * (every secure-page route asks for one). No cookies, no storage, no logging: an answer is a
 * result value, never thrown, and nothing here writes to the console.
 *
 * Header names are WEB_API's (a test checks them); they are repeated as literals so the browser
 * bundle does not pull zod and the whole contracts package in.
 */

const HEADERS = {
  linkToken: "x-link-token",
  turnstile: "x-turnstile-token",
  correlationId: "x-correlation-id",
} as const;

/** The base path of the pass-through (next.config.ts `basePath` + `/api`). */
export const API_BASE = "/l/api";

/** The routes this app calls, by a short name. Each must be a secure-pages route (test/api.test.ts). */
export const ENDPOINTS = {
  resolveLink: { service: "auth-security-service", method: "resolveLink" },
  startOtp: { service: "auth-security-service", method: "startOtp" },
  verifyOtp: { service: "auth-security-service", method: "verifyOtp" },
  setPin: { service: "auth-security-service", method: "setPin" },
  verifyPin: { service: "auth-security-service", method: "verifyPin" },
  startPinReset: { service: "auth-security-service", method: "startPinReset" },
  freeze: { service: "auth-security-service", method: "freeze" },
  unfreeze: { service: "auth-security-service", method: "unfreeze" },
  startPasskeyCheck: { service: "auth-security-service", method: "startPasskeyCheck" },
  finishPasskeyCheck: { service: "auth-security-service", method: "finishPasskeyCheck" },
  startEmailCode: { service: "auth-security-service", method: "startEmailCode" },
  finishEmailCode: { service: "auth-security-service", method: "finishEmailCode" },
  startPasskeyRegistration: {
    service: "auth-security-service",
    method: "startPasskeyRegistration",
  },
  finishPasskeyRegistration: {
    service: "auth-security-service",
    method: "finishPasskeyRegistration",
  },
  addEmail: { service: "auth-security-service", method: "addEmail" },
  startFactorAdd: { service: "auth-security-service", method: "startFactorAdd" },
  removeFactor: { service: "auth-security-service", method: "removeFactor" },
  cancelFactor: { service: "auth-security-service", method: "cancelFactor" },
  confirmEmail: { service: "auth-security-service", method: "confirmEmail" },
  // The Vault (D-156): the PIN gives a one-time pass for one action (and card).
  verifyVaultPin: { service: "auth-security-service", method: "verifyVaultPin" },
  getStatus: { service: "order-booking-service", method: "getStatus" },
  // The final-price page (D-166 item 18): the link's booking, read and answered.
  getFinalQuote: { service: "order-booking-service", method: "getFinalQuote" },
  answerFinalQuote: { service: "order-booking-service", method: "answerFinalQuote" },
  getPaymentSession: { service: "wallet-payments-service", method: "getPaymentSession" },
  // Deprecated (D-152): only for links opened in Checkout mode, when getPaymentSession is NOT_FOUND.
  getCheckoutUrl: { service: "wallet-payments-service", method: "getCheckoutUrl" },
  getVault: { service: "wallet-payments-service", method: "getVault" },
  startCardSetup: { service: "wallet-payments-service", method: "startCardSetup" },
  setDefaultCard: { service: "wallet-payments-service", method: "setDefaultCard" },
  removeCard: { service: "wallet-payments-service", method: "removeCard" },
  // The approve page's "Paying with … · change" (D-156 item 8): brand and last 4, no expiry.
  listCards: { service: "wallet-payments-service", method: "listCards" },
  recordConsent: { service: "user-service", method: "recordConsent" },
  exportData: { service: "user-service", method: "exportData" },
  closeAccount: { service: "user-service", method: "closeAccount" },
  listClients: { service: "mcp-connector-service", method: "listClients" },
  unlinkClient: { service: "mcp-connector-service", method: "unlinkClient" },
} as const;

export type EndpointName = keyof typeof ENDPOINTS;

type Def<N extends EndpointName> =
  (typeof RPC)[(typeof ENDPOINTS)[N]["service"]][(typeof ENDPOINTS)[N]["method"] &
    keyof (typeof RPC)[(typeof ENDPOINTS)[N]["service"]]];

/** What the method answers (the gateway may trim it to `pageOutput`, as for `resolveLink`). */
export type Output<N extends EndpointName> =
  Def<N> extends { output: infer O extends z.ZodType } ? z.output<O> : never;

/**
 * Codes the page may get: the method's own (contracts), plus five of this client's:
 * NETWORK (no answer), UNAVAILABLE (an answer that is not the API's), TURNSTILE (no token solved),
 * TURNSTILE_SILENT (Cloudflare never answered, D-262) and the gateway's generic ones.
 */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; code: string };

export interface ApiOptions {
  token: string;
  /** Solves one Turnstile challenge and gives its token (src/lib/turnstile.ts). */
  turnstile: () => Promise<string>;
  fetch?: typeof fetch;
}

export interface Api {
  call<N extends EndpointName>(
    name: N,
    body: Record<string, unknown>,
  ): Promise<ApiResult<Output<N>>>;
}

function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const error = body.error;
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : undefined;
}

export function createApi({ token, turnstile, fetch: fetchImpl = fetch }: ApiOptions): Api {
  return {
    async call(name, body) {
      const { service, method } = ENDPOINTS[name];
      let turnstileToken: string;
      try {
        turnstileToken = await turnstile();
      } catch (error) {
        return {
          ok: false,
          code: error instanceof TurnstileSilent ? "TURNSTILE_SILENT" : "TURNSTILE",
        };
      }
      let response: Response;
      try {
        response = await fetchImpl(`${API_BASE}/${service}/${method}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADERS.linkToken]: token,
            [HEADERS.turnstile]: turnstileToken,
            [HEADERS.correlationId]: crypto.randomUUID(),
          },
          body: JSON.stringify(body),
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: "no-referrer",
        });
      } catch {
        return { ok: false, code: "NETWORK" };
      }
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        return { ok: false, code: "UNAVAILABLE" };
      }
      if (response.ok) return { ok: true, data: parsed as never };
      return { ok: false, code: errorCode(parsed) ?? "UNAVAILABLE" };
    },
  };
}

/** A fresh idempotency key for one user action; a retry of the same action reuses it. */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}
