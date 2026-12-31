import { catalogueQuotesMethods, RpcMeta } from "@heydovo/contracts";
import type { KnownErrorCode } from "@heydovo/contracts";

import { bulkUpload } from "./bulk";
import {
  getProducts,
  getService,
  getVendorProduct,
  getVendorService,
  listVendorProducts,
  listVendorServices,
  setProductStock,
  upsertProduct,
  upsertService,
} from "./catalogue";
import type { Deps } from "./deps";
import { handleEvent } from "./events";
import { getRankingWeights, searchProducts, searchServices } from "./finder";
import {
  addImportRows,
  discardImport,
  getImport,
  listImports,
  publishImport,
  saveImportItem,
  startImport,
} from "./imports";
import { runDaily, runMinute } from "./jobs";
import { AppError } from "./lib/errors";
import { getProductImages, uploadProductImage } from "./photos";
import { acceptQuote, createQuoteRequest, submitQuote } from "./quotes";
import { refuse } from "./refuse";

/**
 * Every method of the contract, independent of how it is reached (src/index.ts puts each on its
 * caller's entrypoint). Every call:
 * - takes `(input, meta)` as packages/sdk sends it, and validates both and its output against
 *   packages/contracts (an output that breaks it is a bug: logged at error, INTERNAL_ERROR);
 * - refuses only with the method's own codes, or those any method may answer, with one generic
 *   message; anything unexpected (a database or vendor-service failure, a bug) is UNAVAILABLE;
 * - logs only the method, the code and an error's type, SQLSTATE or number (Cloudflare Images'):
 *   never the input (a search, a quote's description, a location, a photo) or an error's message.
 */

type Method = keyof typeof catalogueQuotesMethods;
type Work = (deps: Deps, input: never, correlationId: string) => Promise<unknown>;

/**
 * shortcut: reading a photo of a menu (D-221) is not built (CLAUDE.md). Its input is still checked
 * (`call`), then UNAVAILABLE, which is also its answer while reading is switched off.
 */
const notBuilt: Work = () => Promise.reject(refuse("UNAVAILABLE"));

const METHODS: Record<Method, Work> = {
  searchProducts,
  searchServices,
  getProducts,
  getService,
  upsertProduct,
  bulkUpload,
  upsertService,
  listVendorProducts,
  listVendorServices,
  getVendorProduct,
  getVendorService,
  setProductStock,
  uploadProductImage,
  getProductImages,
  createQuoteRequest,
  submitQuote,
  acceptQuote,
  getRankingWeights,
  startImport,
  addImportRows,
  addImportPage: notBuilt,
  getImport,
  listImports,
  saveImportItem,
  publishImport,
  discardImport,
};

const ANY_METHOD: readonly string[] = [
  "VALIDATION_FAILED",
  "FORBIDDEN",
  "IDEMPOTENCY_KEY_REUSED",
  "UNAVAILABLE",
];

/** A SQLSTATE, or Cloudflare Images' error number (9422: this month's transformations are used up). */
const causeCode = (error: unknown): string | number | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  if (typeof code === "number" && Number.isInteger(code)) return code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

export function createHandlers(deps: Deps) {
  async function call(method: Method, input: unknown, meta: unknown): Promise<unknown> {
    const parsedMeta = RpcMeta.safeParse(meta);
    if (!parsedMeta.success) throw refuse("VALIDATION_FAILED");
    const { correlationId } = parsedMeta.data;
    const log = deps.logger(correlationId);
    const def = catalogueQuotesMethods[method];
    try {
      const parsed = def.input.safeParse(input);
      if (!parsed.success) throw refuse("VALIDATION_FAILED");
      const output = await METHODS[method](deps, parsed.data as never, correlationId);
      const checked = def.output.safeParse(output);
      if (!checked.success) {
        log.error("output breaks its contract", { method });
        throw refuse("INTERNAL_ERROR");
      }
      return checked.data;
    } catch (error) {
      if (error instanceof AppError) {
        const allowed =
          error.code === "INTERNAL_ERROR" ||
          ANY_METHOD.includes(error.code) ||
          (def.errors as readonly string[]).includes(error.code);
        if (!allowed) {
          log.error("undeclared refusal", { method, code: error.code });
          throw refuse("UNAVAILABLE");
        }
        log.info("refused", { method, code: error.code });
        throw refuse(error.code as KnownErrorCode);
      }
      log.error("failed", {
        method,
        errorType: error instanceof Error ? error.name : typeof error,
        causeCode: causeCode(error),
      });
      throw refuse("UNAVAILABLE");
    }
  }

  const methods = Object.fromEntries(
    (Object.keys(METHODS) as Method[]).map((m) => [
      m,
      (input: unknown, meta: unknown) => call(m, input, meta),
    ]),
  ) as Record<Method, (input: unknown, meta: unknown) => Promise<unknown>>;

  return {
    ...methods,
    /** A queue message: VALIDATION_FAILED for one that breaks its contract (dead-letter it). */
    handleEvent: (body: unknown) => handleEvent(deps, body),
    runMinute: (correlationId: string, publish?: () => Promise<void>) =>
      runMinute(deps, correlationId, publish),
    runDaily: (correlationId: string) => runDaily(deps, correlationId),
  };
}

export type Handlers = ReturnType<typeof createHandlers>;
