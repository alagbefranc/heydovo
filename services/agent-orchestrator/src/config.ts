import { E164 } from "@heydovo/contracts";
import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, agent-orchestrator), checked at start-up: a missing or
 * malformed one refuses to serve. No secret: the model is reached only through messaging-gateway's
 * relay, which holds the Telnyx key (D-078 rule 1).
 * - AGENT_ENABLED: the feature flag; anything but "true" acks every message and sends nothing.
 * - HEYDOVO_NUMBER_E164: our own number, the one phone number the reply filter lets through.
 * - VAULT_ENABLED (D-158 item 2): the Vault in the conversation (the `vault` link and the offer
 *   after sign-up); anything but "true" texts neither. On for staging only, off in production until
 *   the wallet caps declined card setups per customer.
 * - BOOKINGS_ENABLED (D-177): trades offered; anything but "true" hides search_services and
 *   create_booking_draft and the prompt says bookings are coming soon. Mirrors order-booking's
 *   BOOKINGS_LIFECYCLE_ENABLED: on for staging, off in production until bookings launch.
 * - PICKUP_READY_ENABLED (D-250): the "your order is ready" text with a pickup order's code;
 *   anything but "true" acks `order.ready` with nothing sent.
 */
export const Config = BaseEnv.extend({
  AGENT_ENABLED: z.enum(["true", "false"]).default("false"),
  HEYDOVO_NUMBER_E164: E164,
  VAULT_ENABLED: z.enum(["true", "false"]).default("false"),
  BOOKINGS_ENABLED: z.enum(["true", "false"]).default("false"),
  PICKUP_READY_ENABLED: z.enum(["true", "false"]).default("false"),
});

export type Config = z.output<typeof Config>;
