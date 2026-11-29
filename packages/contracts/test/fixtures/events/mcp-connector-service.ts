import type { mcpConnectorEvents } from "../../../src/events/mcp-connector-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const client = { userId: sample.userId, clientId: id(70), clientName: "Meta Muse" } as const;

export const mcpConnectorEventFixtures: EventFixtures<typeof mcpConnectorEvents> = {
  "client.linked": {
    valid: [client],
    invalid: [
      { ...client, clientName: "" },
      { ...client, userId: undefined },
      { ...client, clientId: "muse" },
    ],
  },
  "client.unlinked": {
    valid: [
      { ...client, reason: "owner" },
      { ...client, reason: "inactive" },
    ],
    invalid: [client, { ...client, reason: "hacked" }],
  },
};
