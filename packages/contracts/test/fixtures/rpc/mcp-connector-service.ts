import type { z } from "zod";

import type { LinkedClient, mcpConnectorMethods } from "../../../src/rpc/mcp-connector-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const client: z.input<typeof LinkedClient> = {
  clientId: id(70),
  clientName: "Meta Muse",
  scopes: ["read", "order"],
  linkedAt: sample.time,
};

export const mcpConnectorRpcFixtures: RpcFixtures<typeof mcpConnectorMethods> = {
  listClients: {
    input: {
      valid: [{ userId: sample.userId }],
      invalid: [{}, { userId: "me" }, { linkToken: sample.linkToken }],
    },
    output: {
      valid: [
        { clients: [client, { ...client, scopes: ["read"], lastUsedAt: sample.later }] },
        { clients: [] },
      ],
      invalid: [
        { clients: [{ ...client, scopes: [] }] },
        { clients: [{ ...client, scopes: ["admin"] }] },
        {},
      ],
    },
  },
  unlinkClient: {
    input: {
      valid: [{ userId: sample.userId, clientId: id(70), idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, clientId: id(70) },
        { userId: sample.userId, idempotencyKey: key },
        { userId: sample.userId, clientId: "muse", idempotencyKey: key },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
};
