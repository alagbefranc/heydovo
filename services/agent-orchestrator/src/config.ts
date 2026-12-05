import { E164 } from "@heydovo/contracts";
import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, agent-orchestrator), checked at start-up: a missing or
 * malformed one refuses to serve. No secret: the model is reached only through messaging-gateway's
 * relay, which holds the Telnyx key (D-078 rule 1).
 * - AGENT_ENABLED: the feature flag; anything but "true" acks every message and sends nothing.
 * - HEYDOVO_NUMBER_E164: our own number, the one phone number the reply filter lets through.
 */
export const Config = BaseEnv.extend({
  AGENT_ENABLED: z.enum(["true", "false"]).default("false"),
  HEYDOVO_NUMBER_E164: E164,
});

export type Config = z.output<typeof Config>;
