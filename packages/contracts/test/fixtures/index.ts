import { adminServiceEventFixtures } from "./events/admin-service";
import { agentOrchestratorEventFixtures } from "./events/agent-orchestrator";
import { authSecurityEventFixtures } from "./events/auth-security-service";
import { catalogueQuotesEventFixtures } from "./events/catalogue-quotes-service";
import { deliveryServiceEventFixtures } from "./events/delivery-service";
import { mcpConnectorEventFixtures } from "./events/mcp-connector-service";
import { messagingGatewayEventFixtures } from "./events/messaging-gateway";
import { orderBookingEventFixtures } from "./events/order-booking-service";
import { privacyEventFixtures } from "./events/privacy";
import { reviewsDisputesEventFixtures } from "./events/reviews-disputes-service";
import { userServiceEventFixtures } from "./events/user-service";
import { vendorServiceEventFixtures } from "./events/vendor-service";
import { walletPaymentsEventFixtures } from "./events/wallet-payments-service";
import { adminServiceRpcFixtures } from "./rpc/admin-service";
import { analyticsServiceRpcFixtures } from "./rpc/analytics-service";
import { authSecurityRpcFixtures } from "./rpc/auth-security-service";
import { catalogueQuotesRpcFixtures } from "./rpc/catalogue-quotes-service";
import { deliveryServiceRpcFixtures } from "./rpc/delivery-service";
import { mcpConnectorRpcFixtures } from "./rpc/mcp-connector-service";
import { orderBookingMcpFixtures, userServiceMcpFixtures } from "./rpc/mcp-doors";
import { messagingGatewayRpcFixtures } from "./rpc/messaging-gateway";
import { notificationRpcFixtures } from "./rpc/notification-service";
import { orderBookingRpcFixtures } from "./rpc/order-booking-service";
import { reviewsDisputesRpcFixtures } from "./rpc/reviews-disputes-service";
import { userServiceRpcFixtures } from "./rpc/user-service";
import { vendorServiceRpcFixtures } from "./rpc/vendor-service";
import { walletPaymentsRpcFixtures } from "./rpc/wallet-payments-service";
import type { Examples } from "./types";

export * from "./sample";
export * from "./templates";
export * from "./tools";
export type * from "./types";

/** Valid and invalid examples of every event's data, by event type. */
export const EVENT_FIXTURES: Record<string, Examples<unknown>> = {
  ...adminServiceEventFixtures,
  ...agentOrchestratorEventFixtures,
  ...authSecurityEventFixtures,
  ...catalogueQuotesEventFixtures,
  ...deliveryServiceEventFixtures,
  ...mcpConnectorEventFixtures,
  ...messagingGatewayEventFixtures,
  ...orderBookingEventFixtures,
  ...privacyEventFixtures,
  ...reviewsDisputesEventFixtures,
  ...userServiceEventFixtures,
  ...vendorServiceEventFixtures,
  ...walletPaymentsEventFixtures,
};

interface MethodExamples {
  input: Examples<unknown>;
  output: Examples<unknown>;
}

/** Valid and invalid examples of every method's input and output, by service and method name. */
export const RPC_FIXTURES: Record<string, Record<string, MethodExamples>> = {
  "admin-service": adminServiceRpcFixtures,
  "analytics-service": analyticsServiceRpcFixtures,
  "auth-security-service": authSecurityRpcFixtures,
  "catalogue-quotes-service": catalogueQuotesRpcFixtures,
  "delivery-service": deliveryServiceRpcFixtures,
  "mcp-connector-service": mcpConnectorRpcFixtures,
  "messaging-gateway": messagingGatewayRpcFixtures,
  "notification-service": notificationRpcFixtures,
  "order-booking-service": orderBookingRpcFixtures,
  "reviews-disputes-service": reviewsDisputesRpcFixtures,
  "user-service": userServiceRpcFixtures,
  "vendor-service": vendorServiceRpcFixtures,
  "wallet-payments-service": walletPaymentsRpcFixtures,
};

/** Examples of the methods as only Meta Muse's connector calls them (MCP_DOORS). */
export const MCP_DOOR_FIXTURES: Record<string, Record<string, MethodExamples>> = {
  "order-booking-service": orderBookingMcpFixtures,
  "user-service": userServiceMcpFixtures,
};
