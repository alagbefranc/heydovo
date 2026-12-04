import { ERROR_CODES, messagingGatewayMethods, RpcMeta } from "@heydovo/contracts";
import type { z } from "zod";

import { AppError } from "./lib/errors";
import type { Logger } from "./lib/logger";
import { TELNYX_API } from "./telnyx-send";
import type { Fetch } from "./telnyx-send";

/**
 * `lookupNumber` (packages/contracts, auth-security only): Telnyx Number Lookup, by fetch (no SDK),
 * adapted from the samples `phone-number-lookup-nodejs` and `number-lookup-fraud-screener-python`
 * and the skill telnyx-verify-javascript ("Lookup phone number data"). The base lookup (no `type`)
 * of `GET /v2/number_lookup/{e164}` gives North American numbers `data.portability` with
 * `ported_status` ("Y"/"N") and `ported_date` ("YYYY-MM-DD"); the samples' `portability.status`
 * is not in Telnyx's docs and is not read. Number Lookup has no SIM-swap data, so the only kind
 * reported is `port`. Canadian numbers answer 422 until Telnyx support enables Canadian data.
 * - "Y" with a port date still inside the hold → `recent_change`.
 * - "N", or "Y" older → `unavailable`, never `no_recent_change` (D-115): that status means no SIM
 *   change and no port, and a SIM swap is invisible to Number Lookup, so this service never says it.
 * - Anything else (any non-200, a timeout, a lost connection, a body without a readable answer)
 *   → `unavailable`: never an error and never `no_recent_change` (the contract's note).
 * The key goes only to api.telnyx.com, with a 5 s timeout and no redirects. Logs hold the HTTP
 * status and the outcome only: never the number or Telnyx's body (it names the number and carrier).
 */

const TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

type Output = z.output<typeof messagingGatewayMethods.lookupNumber.output>;

export interface LookupDeps {
  apiKey: string;
  fetch: Fetch;
  now: () => number;
  /** `simChangeHoldHours` (packages/contracts settings, D-059). */
  holdHours: number;
  log: Logger;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Midnight UTC of a real "YYYY-MM-DD", or undefined. */
function dayStart(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== value ? undefined : at;
}

export async function lookupNumber(deps: LookupDeps, phoneE164: string): Promise<Output> {
  const now = deps.now();
  const checkedAt = new Date(now).toISOString();
  const unavailable = (reason: string, httpStatus?: number): Output => {
    deps.log.warn("number_lookup", { outcome: "unavailable", reason, httpStatus });
    return { status: "unavailable", checkedAt };
  };

  let response: Response;
  try {
    response = await deps.fetch(`${TELNYX_API}/number_lookup/${encodeURIComponent(phoneE164)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${deps.apiKey}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return unavailable(
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network",
    );
  }
  // 422: a Canadian number while Telnyx's Canadian data is off for the account.
  if (response.status !== 200) return unavailable("http", response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return unavailable("malformed", 200);
  }
  const data = isRecord(body) ? body["data"] : undefined;
  const portability = isRecord(data) ? data["portability"] : undefined;
  if (!isRecord(portability)) return unavailable("no_portability", 200);

  const ported = portability["ported_status"];
  // No recent port is not "no change": Telnyx cannot see a SIM swap (D-115).
  const noRecentPort = (): Output => {
    deps.log.info("number_lookup", { outcome: "unavailable", reason: "no_recent_port" });
    return { status: "unavailable", checkedAt };
  };
  if (ported === "N") return noRecentPort();
  if (ported !== "Y") return unavailable("unknown_status", 200);
  const day = dayStart(portability["ported_date"]);
  if (day === undefined) return unavailable("no_date", 200);
  // Telnyx gives the day, not the time: a port on day D may have happened at 23:59 UTC, so it
  // counts as recent until D + 1 day + the hold (never shorter than the hold, up to a day longer).
  // changedAt reports what Telnyx said: the day, at 00:00Z.
  if (now < day + DAY_MS + deps.holdHours * HOUR_MS) {
    deps.log.info("number_lookup", { outcome: "recent_change" });
    return {
      status: "recent_change",
      kind: "port",
      changedAt: new Date(day).toISOString(),
      checkedAt,
    };
  }
  return noRecentPort();
}

const invalid = () =>
  new AppError("VALIDATION_FAILED", ERROR_CODES.VALIDATION_FAILED, "Invalid request");

/**
 * The RPC call as packages/sdk sends it, `(input, meta)`, both checked against the contract; the
 * only refusal is VALIDATION_FAILED. `deps` is built only after both pass (it reads the config).
 */
export async function lookupRpc(
  input: unknown,
  meta: unknown,
  deps: (correlationId: string) => LookupDeps | undefined,
  now: () => number,
): Promise<Output> {
  const parsedMeta = RpcMeta.safeParse(meta);
  const parsed = messagingGatewayMethods.lookupNumber.input.safeParse(input);
  if (!parsedMeta.success || !parsed.success) throw invalid();
  const d = deps(parsedMeta.data.correlationId);
  // Without a valid config (logged by loadEnv) there is no answer: unavailable, as the contract says.
  if (d === undefined) return { status: "unavailable", checkedAt: new Date(now()).toISOString() };
  return lookupNumber(d, parsed.data.phoneE164);
}
