import { z } from "zod";

import { text, Uuid } from "../common/primitives";
import { defineEvents } from "./define";

/** Meta Muse clients (docs/ALGORITHMS.md §24). The client name is untrusted text. */

/** "owner": the secure page or UNLINK by text. "inactive": 90 days unused. "erasure": §22. */
export const ClientUnlinkReason = z
  .enum(["owner", "inactive", "erasure"])
  .meta({ id: "ClientUnlinkReason" });

const producers = ["mcp-connector-service"] as const;
const consumers = ["agent-orchestrator", "notification-service", "auth-security-service"] as const;

const client = z.object({ userId: Uuid, clientId: Uuid, clientName: text(80) });

export const mcpConnectorEvents = defineEvents({
  "client.linked": { producers, consumers, data: client, shape: "mixed" },
  "client.unlinked": {
    producers,
    consumers,
    data: client.extend({ reason: ClientUnlinkReason }),
    shape: "mixed",
    note: "`reason` is designed [CONFIRM].",
  },
});
