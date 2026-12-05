import type { agentOrchestratorEvents } from "../../../src/events/agent-orchestrator";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const handoff = { userId: sample.userId, conversationId: id(90), reason: "user_asked" } as const;

export const agentOrchestratorEventFixtures: EventFixtures<typeof agentOrchestratorEvents> = {
  "handoff.requested": {
    valid: [handoff, { ...handoff, reason: "model_unavailable" }],
    invalid: [
      { ...handoff, reason: "bored" },
      { ...handoff, userId: undefined },
      { ...handoff, conversationId: sample.phone },
    ],
  },
  "handoff.ended": {
    valid: [
      { ...handoff, reason: "staff_ended" },
      { ...handoff, reason: "timed_out" },
      { ...handoff, reason: "user_ended" },
    ],
    invalid: [handoff, { userId: sample.userId, reason: "staff_ended" }],
  },
};
