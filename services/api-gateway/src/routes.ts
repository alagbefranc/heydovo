import {
  ALL_METHODS,
  DOCUMENT_MAX_BASE64,
  IMPORT_DESCRIPTION_MAX,
  IMPORT_MAX_ROWS,
  IMPORT_PRICE_TEXT_MAX,
  IMPORT_TEXT_MAX,
  inputFields,
  PRODUCT_IMAGE_MAX_BASE64,
  WEB_ENTRYPOINT,
  webInput,
  webPath,
} from "@heydovo/contracts";
import type { MethodDef, ServiceName, WebApp, WebRoute } from "@heydovo/contracts";
import type { z } from "zod";

/**
 * The routing table: an explicit allow-list built from packages/contracts at start-up. Only methods
 * the contracts mark web-facing (`web`) get a route, at `/api/<service>/<method>`; every internal
 * method is unreachable because it is simply not in the table (services/api-gateway/CLAUDE.md).
 *
 * Building the table also checks what the gateway relies on, so a contract change it cannot honour
 * fails the build and the tests instead of reaching production:
 * - each route lands on its web app's entrypoint (`WEB_ENTRYPOINT`), never another one;
 * - every `supplied` field is one the gateway knows how to fill from that proof (or knows it must
 *   leave empty);
 * - a field that carries the request's own credential (the link token, the staff session) is only
 *   ever supplied to auth-security (D-021, D-036).
 */

export const AUTH_SERVICE: ServiceName = "auth-security-service";

/** Supplied fields that carry the request's own credential. Only auth-security may receive them. */
export const CREDENTIAL_FIELDS: ReadonlySet<string> = new Set(["token", "linkToken", "staffJwt"]);

/**
 * The supplied fields the gateway knows, per proof. The values are filled in `supplied.ts`; a field
 * listed as `empty` is one the contracts say a browser can never send and the proof cannot give (a
 * phone number, a typed code, a button token): it stays empty, as `WebRoute` documents.
 */
export const KNOWN_SUPPLIED: Record<WebRoute["proof"]["kind"], Record<string, "fill" | "empty">> = {
  link: {
    token: "fill",
    linkToken: "fill",
    userId: "fill",
    refType: "fill",
    refId: "fill",
    ref: "empty",
    phoneE164: "empty",
    buttonToken: "empty",
    code: "empty",
  },
  vendor_session: { actor: "fill", author: "fill", vendorId: "fill", twoFactorAt: "fill" },
  staff_session: { actor: "fill", author: "fill", staffJwt: "fill", twoFactorAt: "fill" },
  applicant_session: { authUserId: "fill" },
};

/**
 * Supplied fields with a fixed value for one route, set by the gateway whatever the proof: the
 * setup page records consent through the web (user-service.recordConsent's contract comment).
 */
export const ROUTE_CONSTANTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "user-service.recordConsent": { method: "web" },
};

/**
 * Routes whose page must never see the whole output: `resolveLink` (the user, link id, ref and OTP
 * state stay with the gateway) and `startPinReset` (the reset link is texted, D-074, D-080).
 * Trimming is opt-in through the contract's `pageOutput`, so the build fails if either loses it.
 */
export const PAGE_OUTPUT_REQUIRED: ReadonlySet<string> = new Set([
  "auth-security-service.resolveLink",
  "auth-security-service.startPinReset",
]);

/**
 * Request bodies are small JSON objects; the exceptions carry a file: a catalogue sheet, a product
 * photo (D-209), a photo of a menu (D-221, D-238) and a vendor document (D-194), each of these three
 * at most 10 MB, so 13,333,336 base64 characters; or a store's rows (D-238, below). Workers accept a
 * request body of 100 MB (Free and Pro plans), so the cap here, not the platform's, is the limit;
 * the body is read capped (src/gateway.ts) and passed on over the service binding, well inside an
 * RPC message's 32 MiB.
 */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
/**
 * The most text one imported row needs: section, name, brand, size and unit, a description and a
 * price, each as long as a draft keeps it. The service cuts a longer cell, so the page sends fewer
 * rows a call when cells are long; one row always fits, even with every cell as long as a
 * spreadsheet's can be.
 */
const IMPORT_ROW_TEXT_MAX = 5 * IMPORT_TEXT_MAX + IMPORT_DESCRIPTION_MAX + IMPORT_PRICE_TEXT_MAX;
/**
 * The contract counts characters (UTF-16 units), the body bytes: one is at most 3 in UTF-8. JSON
 * writes a control character in 6, so the page must cut its calls by the bytes it sends.
 */
const UTF8_BYTES_PER_CHARACTER = 3;
const MAX_BODY_BYTES: Record<string, number> = {
  // `contentBase64` is at most 4,000,000 characters (packages/contracts).
  "catalogue-quotes-service.bulkUpload": 4_000_000 + DEFAULT_MAX_BODY_BYTES,
  "catalogue-quotes-service.uploadProductImage": PRODUCT_IMAGE_MAX_BASE64 + DEFAULT_MAX_BODY_BYTES,
  "catalogue-quotes-service.addImportPage": PRODUCT_IMAGE_MAX_BASE64 + DEFAULT_MAX_BODY_BYTES,
  // The text of 100 full rows; the 64 KiB hold their field names and short fields.
  "catalogue-quotes-service.addImportRows":
    IMPORT_MAX_ROWS * IMPORT_ROW_TEXT_MAX * UTF8_BYTES_PER_CHARACTER + DEFAULT_MAX_BODY_BYTES,
  "vendor-service.uploadDocument": DOCUMENT_MAX_BASE64 + DEFAULT_MAX_BODY_BYTES,
  "vendor-service.uploadApplicationDocument": DOCUMENT_MAX_BASE64 + DEFAULT_MAX_BODY_BYTES,
};

/**
 * auth-security's session checks are internal methods the gateway alone may call (their caller
 * table is `api-gateway`). They sit on the entrypoint of the web app whose sessions they check, so
 * the gateway binds nothing but the three web entrypoints.
 */
export const SESSION_CHECKS: Partial<Record<WebApp, readonly string[]>> = {
  "vendor-portal": ["verifyVendorSession", "verifyApplicantSession"],
  "admin-portal": ["verifyStaffSession"],
};

export interface Route {
  /** `<service>.<method>`, as in packages/contracts. */
  id: string;
  path: string;
  service: ServiceName;
  name: string;
  def: MethodDef;
  web: WebRoute;
  /** The env binding that reaches this route's service entrypoint. */
  binding: string;
  /** What a browser may send: the input without the supplied fields, unknown fields rejected. */
  body: z.ZodType;
  maxBodyBytes: number;
  /**
   * Auth, PIN, OTP, link, payment and staff routes: errors carry the code and a generic message only
   * (docs/AUTH.md §8; a staff sign-in that does not match is never told why, D-080).
   */
  sensitive: boolean;
}

/** One service binding: a service's web entrypoint for one app, and the methods called on it. */
export interface BindingSpec {
  name: string;
  service: ServiceName;
  app: WebApp;
  entrypoint: string;
  /** The Worker's name in wrangler.jsonc (docs/ENV.md; scripts/check-bindings.mjs). */
  worker: string;
  methods: readonly string[];
}

export interface RouteTable {
  routes: ReadonlyMap<string, Route>;
  bindings: readonly BindingSpec[];
}

/** `wallet-payments-service` + `secure-pages` → `WALLET_PAYMENTS_SECURE_PAGES`. */
export function bindingName(service: ServiceName, app: WebApp): string {
  const short = service.replace(/-service$/, "");
  return `${short}_${app}`.toUpperCase().replaceAll("-", "_");
}

const SAFE_SEGMENT = /^[a-z][a-z-]{1,60}$/;
const SAFE_METHOD = /^[a-z][A-Za-z]{1,60}$/;

export function buildRoutes(methods: readonly MethodDef[]): RouteTable {
  const routes = new Map<string, Route>();
  const bindings = new Map<string, { spec: Omit<BindingSpec, "methods">; methods: Set<string> }>();

  for (const def of methods) {
    const web = def.web;
    if (web === undefined) continue;
    const where = def.id;
    if (!SAFE_SEGMENT.test(def.service) || !SAFE_METHOD.test(def.name)) {
      throw new Error(`${where}: a service or method name the router does not accept`);
    }
    if (web.entrypoint !== WEB_ENTRYPOINT[web.app]) {
      throw new Error(`${where}: lands on ${web.entrypoint}, not ${WEB_ENTRYPOINT[web.app]}`);
    }
    const fields = new Set(inputFields(def));
    const known = KNOWN_SUPPLIED[web.proof.kind];
    for (const field of web.supplied) {
      if (!fields.has(field)) throw new Error(`${where}: supplies ${field}, not an input field`);
      if (CREDENTIAL_FIELDS.has(field) && def.service !== AUTH_SERVICE) {
        throw new Error(`${where}: ${field} carries a credential and goes only to auth-security`);
      }
      const constant = Object.hasOwn(ROUTE_CONSTANTS, def.id)
        ? Object.hasOwn(ROUTE_CONSTANTS[def.id] ?? {}, field)
        : false;
      if (!Object.hasOwn(known, field) && !constant) {
        throw new Error(`${where}: the gateway cannot supply ${field} from a ${web.proof.kind}`);
      }
    }

    if (PAGE_OUTPUT_REQUIRED.has(def.id) && (web.pageOutput?.length ?? 0) === 0) {
      throw new Error(`${where}: needs a pageOutput, so its page never gets the whole output`);
    }

    const path = webPath(def);
    if (routes.has(path)) throw new Error(`${where}: a second route at ${path}`);
    const binding = bindingName(def.service, web.app);
    routes.set(path, {
      id: def.id,
      path,
      service: def.service,
      name: def.name,
      def,
      web,
      binding,
      body: webInput(def),
      maxBodyBytes: MAX_BODY_BYTES[def.id] ?? DEFAULT_MAX_BODY_BYTES,
      sensitive:
        web.proof.kind === "link" ||
        web.proof.kind === "staff_session" ||
        web.rateLimit !== "standard" ||
        def.service === AUTH_SERVICE,
    });

    let entry = bindings.get(binding);
    if (entry === undefined) {
      entry = {
        spec: {
          name: binding,
          service: def.service,
          app: web.app,
          entrypoint: web.entrypoint,
          worker: `heydovo-${def.service}`,
        },
        methods: new Set(),
      };
      bindings.set(binding, entry);
    }
    entry.methods.add(def.name);
  }

  // The session checks ride on auth-security's vendor-portal and admin-portal entrypoints.
  for (const [app, methods] of Object.entries(SESSION_CHECKS) as [WebApp, readonly string[]][]) {
    const entry = bindings.get(bindingName(AUTH_SERVICE, app));
    for (const method of methods) entry?.methods.add(method);
  }
  const secure = bindings.get(bindingName(AUTH_SERVICE, "secure-pages"));
  if (secure !== undefined) secure.methods.add("resolveLink");

  return {
    routes,
    bindings: [...bindings.values()]
      .map(({ spec, methods: names }) => ({ ...spec, methods: [...names].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

const table = buildRoutes(ALL_METHODS);

/** Every route, by path. */
export const ROUTES: ReadonlyMap<string, Route> = table.routes;

/** Every service binding the gateway needs, declared in wrangler.jsonc. */
export const BINDINGS: readonly BindingSpec[] = table.bindings;
