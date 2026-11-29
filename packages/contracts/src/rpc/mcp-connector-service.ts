import { z } from "zod";

import { Ack, IdempotencyKey, IsoUtc, text, Uuid } from "../common/primitives";
import { defineMethods, viaLink } from "./define";

/**
 * mcp-connector-service: the public MCP endpoint for Meta Muse (docs/ALGORITHMS.md §24). The owner
 * lists and unlinks clients on a secure page (`clients` link) or by texting UNLINK.
 */

/** `read`: search, track, balance. `order`: drafts, confirm, cancel, top-up. */
export const McpScope = z.enum(["read", "order"]).meta({ id: "McpScope" });

export const LinkedClient = z
  .object({
    clientId: Uuid,
    /** The client's own name from its OAuth registration: untrusted text. */
    clientName: text(80),
    scopes: z.array(McpScope).min(1).max(2),
    linkedAt: IsoUtc,
    lastUsedAt: IsoUtc.optional(),
  })
  .meta({ id: "LinkedClient" });

const web = viaLink(["clients"], { supplied: ["userId"] });

export const mcpConnectorMethods = defineMethods("mcp-connector-service", {
  listClients: {
    kind: "read",
    callers: ["agent-orchestrator"],
    web,
    input: z.strictObject({ userId: Uuid }),
    output: z.object({ clients: z.array(LinkedClient).max(50) }),
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  unlinkClient: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web,
    input: z.strictObject({ userId: Uuid, clientId: Uuid, idempotencyKey: IdempotencyKey }),
    /** The client's tokens are revoked before this returns. */
    output: Ack,
    errors: ["NOT_FOUND"],
    shape: "designed",
  },
});
