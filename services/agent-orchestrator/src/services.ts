import {
  authSecurityMethods,
  catalogueQuotesMethods,
  messagingGatewayMethods,
  orderBookingMethods,
  userServiceMethods,
} from "@heydovo/contracts";
import type { RelayModel } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import type { RelayMessage, RelayRefusal, RelayTool, RelayToolCall } from "./types";

/**
 * The other services, through packages/sdk's typed clients (contract input and output, the caller
 * table, timeouts, retries). Only messaging-gateway's relay is bound in phase 1. The others are
 * bound once their entrypoint for this service exists and infra/bindings/allow-list.json lists it
 * (user-service, auth-security: guarded) or the service is merged (catalogue-quotes,
 * order-booking): services/agent-orchestrator/PLAN-step16.md. Until then each is `undefined`, and
 * every tool that needs it answers "unavailable" (fails closed).
 */

const caller = "agent-orchestrator" as const;

const clients = (bindings: Record<string, unknown>) => {
  const stub = (name: string) => bindings[name] as RpcStub | undefined;
  const user = stub("USER_SERVICE");
  const auth = stub("AUTH_SECURITY");
  const catalogue = stub("CATALOGUE");
  const orders = stub("ORDER_BOOKING");
  return {
    user:
      user &&
      createRpcClient(userServiceMethods, user, {
        caller,
        methods: [
          "getByPhone",
          "createPending",
          "listAddresses",
          "setOnboardingStep",
          "addAddress",
          "updateProfile",
        ],
      }),
    auth:
      auth && createRpcClient(authSecurityMethods, auth, { caller, methods: ["createSecureLink"] }),
    catalogue:
      catalogue &&
      createRpcClient(catalogueQuotesMethods, catalogue, {
        caller,
        methods: ["searchProducts", "searchServices"],
      }),
    orders:
      orders &&
      createRpcClient(orderBookingMethods, orders, {
        caller,
        methods: ["requestConfirmation", "requestBookingConfirmation", "getStatus"],
      }),
  };
};

export type Services = ReturnType<typeof clients>;

export const servicesFrom = (env: object): Services => clients(env as Record<string, unknown>);

/** The staging primary; the relay falls back to the other allowed model itself (D-078 rule 8). */
export const MODEL: RelayModel = "moonshotai/Kimi-K3";

export type RelayOutcome =
  | { kind: "ok"; content: string | null; toolCalls: RelayToolCall[] | undefined }
  | { kind: "refused"; reason: RelayRefusal }
  /** UNAVAILABLE, a timeout, or an answer outside the contract. */
  | { kind: "failed" };

export interface RelayRequest {
  phoneE164: string;
  verified: boolean;
  messages: RelayMessage[];
  tools?: RelayTool[];
  toolChoice?: "none" | "auto";
  idempotencyKey: string;
}

export type Relay = (request: RelayRequest, correlationId: string) => Promise<RelayOutcome>;

/** The model through messaging-gateway's relay: never retried here (it spends budget, D-116). */
export function relayFrom(binding: unknown): Relay {
  const client = createRpcClient(messagingGatewayMethods, binding as RpcStub, {
    caller,
    methods: ["relayModel"],
    // The relay's own limit is 75 s for all its tries together.
    timeoutMs: { write: 80_000 },
  });
  return async (request, correlationId) => {
    try {
      const out = await client.relayModel({ ...request, model: MODEL }, { correlationId });
      if (out.status === "refused") return { kind: "refused", reason: out.reason };
      return { kind: "ok", content: out.message.content, toolCalls: out.message.tool_calls };
    } catch {
      return { kind: "failed" };
    }
  };
}
