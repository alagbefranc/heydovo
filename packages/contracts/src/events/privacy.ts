import { z } from "zod";

import { Uuid } from "../common/primitives";
import { ServiceName } from "../common/services";
import { defineEvents } from "./define";

/**
 * Every service that holds personal data answers `user.closed` with this once its part is erased
 * or anonymised; user-service tracks the answers against the 30-day deadline (docs/ALGORITHMS.md §22).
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
      "mcp-connector-service",
      "analytics-service",
      "catalogue-quotes-service",
    ],
    consumers: ["user-service"],
    data: z.object({ userId: Uuid, service: ServiceName }),
    shape: "documented",
  },
});
