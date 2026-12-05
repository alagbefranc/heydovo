import { z } from "zod";

import { Uuid } from "../common/primitives";
import { defineEvents } from "./define";

/** Human handoff (services/agent-orchestrator/CLAUDE.md, "Handoff"). */

/** Why the conversation went to a person. The first three are also what the model may give. */
export const HandoffReason = z
  .enum([
    "user_asked",
    "clarification_failed",
    "frustration",
    "tool_limit",
    "model_unavailable",
    "account_frozen",
  ])
  .meta({ id: "HandoffReason" });

/** `user_ended`: the customer asked for Dovo back during the handoff (D-150). */
export const HandoffEndReason = z
  .enum(["staff_ended", "timed_out", "user_ended"])
  .meta({ id: "HandoffEndReason" });

export const agentOrchestratorEvents = defineEvents({
  "handoff.requested": {
    producers: ["agent-orchestrator"],
    consumers: ["admin-service", "notification-service"],
    data: z.object({ userId: Uuid, conversationId: Uuid, reason: HandoffReason }),
    shape: "mixed",
    note: "`conversationId` is designed as a UUID the orchestrator assigns, so the event never carries the phone number that keys the Durable Object.",
  },
  "handoff.ended": {
    producers: ["agent-orchestrator"],
    consumers: ["admin-service", "notification-service"],
    data: z.object({ userId: Uuid, conversationId: Uuid, reason: HandoffEndReason }),
    shape: "mixed",
    note: "Open question: services/admin-service/CLAUDE.md says admin-service publishes handoff.ended when staff end a takeover, and services/agent-orchestrator/CLAUDE.md says handoff.ended returns control to the agent; the CONTRACTS.md table lists only agent-orchestrator as producer. Kept as the table until decided. The end reasons are designed [CONFIRM].",
  },
});
