import type { Config } from "./config";
import type { UberDirectOptions } from "./uber-direct";

/**
 * Staging only (D-151, the owner: "both"). Staging books Uber Direct's test app, where no courier
 * moves unless Uber's Robo Courier drives the delivery, and Uber's webhook may not reach it. So on
 * staging, and nowhere else:
 * - every Create carries the Robo Courier in auto mode (Uber's `test_specifications`), and every
 *   Uber answer must be in test mode (`live_mode: false`, src/uber-direct.ts);
 * - the minute job asks Uber for each unfinished delivery (src/poll.ts).
 * Production and local get neither: the gate is ENVIRONMENT itself, not a variable that could be
 * set there (as order-booking's AUTO_ACCEPT_VENDOR_IDS, D-141).
 */

export const ROBO_COURIER = { robo_courier_specification: { mode: "auto" } } as const;

type Environment = Config["ENVIRONMENT"];

/** The adapter's test-mode options in force: staging only. */
export function uberTestMode(
  environment: Environment,
): Pick<UberDirectOptions, "testSpecifications" | "requireTestMode"> {
  return environment === "staging"
    ? { testSpecifications: ROBO_COURIER, requireTestMode: true }
    : {};
}

/** Whether the minute job asks the provider for unfinished deliveries: staging only. */
export const pollsProvider = (environment: Environment): boolean => environment === "staging";
