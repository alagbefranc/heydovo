import { z } from "zod";

import { Uuid } from "../common/primitives";
import { ServiceName } from "../common/services";
import { defineEvents } from "./define";

/**
 * Every service that holds personal data answers `user.closed` with this once its part is erased
 * or anonymised; user-service tracks the answers against the 30-day deadline (docs/ALGORITHMS.md §22).
 * mcp-connector-service joins this list and `user.closed`'s when it is built (D-241): until then it
 * holds nothing and can answer nobody. An erasure open that day waits for it too, although its
 * `user.closed` went out before: that change must settle those (user-service).
 */
export const privacyEvents = defineEvents({
  "privacy.erasure_completed": {
    producers: [
      "user-service",
      "messaging-gateway",
      "agent-orchestrator",
      "auth-security-service",
      "order-booking-service",
      "wallet-payments-service",
      "delivery-service",
      "reviews-disputes-service",
      "notification-service",
      "analytics-service",
      "catalogue-quotes-service",
    ],
    consumers: ["user-service"],
    data: z.object({ userId: Uuid, service: ServiceName }),
    shape: "documented",
  },
});
