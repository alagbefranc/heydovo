import type { EventDef } from "./define";
import { adminServiceEvents } from "./admin-service";
import { agentOrchestratorEvents } from "./agent-orchestrator";
import { authSecurityEvents } from "./auth-security-service";
import { catalogueQuotesEvents } from "./catalogue-quotes-service";
import { deliveryServiceEvents } from "./delivery-service";
import { mcpConnectorEvents } from "./mcp-connector-service";
import { messagingGatewayEvents } from "./messaging-gateway";
import { orderBookingEvents } from "./order-booking-service";
import { privacyEvents } from "./privacy";
import { reviewsDisputesEvents } from "./reviews-disputes-service";
import { userServiceEvents } from "./user-service";
import { vendorServiceEvents } from "./vendor-service";
import { walletPaymentsEvents } from "./wallet-payments-service";

export * from "./define";
export * from "./envelope";
export * from "./admin-service";
export * from "./agent-orchestrator";
export * from "./auth-security-service";
export * from "./catalogue-quotes-service";
export * from "./delivery-service";
export * from "./mcp-connector-service";
export * from "./messaging-gateway";
export * from "./order-booking-service";
export * from "./privacy";
export * from "./reviews-disputes-service";
export * from "./user-service";
export * from "./vendor-service";
export * from "./wallet-payments-service";

/** Every event, by type. */
export const EVENTS = {
  ...adminServiceEvents,
  ...agentOrchestratorEvents,
  ...authSecurityEvents,
  ...catalogueQuotesEvents,
  ...deliveryServiceEvents,
  ...mcpConnectorEvents,
  ...messagingGatewayEvents,
  ...orderBookingEvents,
  ...privacyEvents,
  ...reviewsDisputesEvents,
  ...userServiceEvents,
  ...vendorServiceEvents,
  ...walletPaymentsEvents,
} as const;

export type KnownEventType = keyof typeof EVENTS;

/** Every event as a list, for anything that walks the registry. */
export const ALL_EVENTS: readonly EventDef[] = Object.values(EVENTS);
