import {
  authSecurityMethods,
  catalogueQuotesMethods,
  deliveryServiceMethods,
  messagingGatewayMethods,
  orderBookingMethods,
  userServiceMethods,
  vendorServiceMethods,
  walletPaymentsMethods,
} from "@heydovo/contracts";
import type { RelayModel } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import type { RelayMessage, RelayRefusal, RelayTool, RelayToolCall } from "./types";

/**
 * The other services, through packages/sdk's typed clients (contract input and output, the caller
 * table, timeouts, retries). Bound: messaging-gateway's relay (AgentOrchestratorRelayApi),
 * catalogue-quotes (CATALOGUE → AgentOrchestratorApi), order-booking (ORDER_BOOKING → AgentApi),
 * user-service (USER_SERVICE → AgentApi), auth-security (AUTH_SECURITY → AgentApi; links only),
 * vendor-service (VENDOR_SERVICE → AgentApi: pickup locations) and delivery-service (DELIVERY, its
 * default entrypoint: quotes), and the wallet (WALLET → AgentApi: `createVaultLink` only, D-156
 * item 2), the last only while VAULT_ENABLED is exactly "true" (D-158 item 2).
 * A binding that is missing is `undefined`, and every tool that needs it answers "unavailable".
 */

const caller = "agent-orchestrator" as const;

const clients = (bindings: Record<string, unknown>) => {
  const stub = (name: string) => bindings[name] as RpcStub | undefined;
  const user = stub("USER_SERVICE");
  const auth = stub("AUTH_SECURITY");
  const catalogue = stub("CATALOGUE");
  const orders = stub("ORDER_BOOKING");
  const vendor = stub("VENDOR_SERVICE");
  const delivery = stub("DELIVERY");
  const wallet = bindings["VAULT_ENABLED"] === "true" ? stub("WALLET") : undefined;
  return {
    vault:
      wallet &&
      createRpcClient(walletPaymentsMethods, wallet, { caller, methods: ["createVaultLink"] }),
    vendor:
      vendor &&
      createRpcClient(vendorServiceMethods, vendor, {
        caller,
        methods: ["getPickupLocation", "getAvailability"],
      }),
    delivery:
      delivery && createRpcClient(deliveryServiceMethods, delivery, { caller, methods: ["quote"] }),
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
        methods: [
          "createDraft",
          "createBookingDraft",
          "requestConfirmation",
          "requestBookingConfirmation",
          "markSummaryShown",
          "getStatus",
          "getTrackLink",
          "getFinalQuoteLink",
          "cancel",
          "chooseOverCapOption",
        ],
      }),
  };
};

export type Services = ReturnType<typeof clients>;

export const servicesFrom = (env: object): Services => clients(env as Record<string, unknown>);

/** The staging primary; the relay falls back to the other allowed model itself (D-078 rule 8). */
export const MODEL: RelayModel = "moonshotai/Kimi-K3";

export type RelayOutcome =
  | {
      kind: "ok";
      content: string | null;
      toolCalls: RelayToolCall[] | undefined;
      model: string;
      usage: { promptTokens: number; completionTokens: number };
    }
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
      return {
        kind: "ok",
        content: out.message.content,
        toolCalls: out.message.tool_calls,
        model: out.model,
        usage: out.usage,
      };
    } catch {
      return { kind: "failed" };
    }
  };
}
