import type { MethodDef } from "./define";
import { adminServiceMethods } from "./admin-service";
import { analyticsServiceMethods } from "./analytics-service";
import { authSecurityMethods } from "./auth-security-service";
import { catalogueQuotesMethods } from "./catalogue-quotes-service";
import { deliveryServiceMethods } from "./delivery-service";
import { mcpConnectorMethods } from "./mcp-connector-service";
import { messagingGatewayMethods } from "./messaging-gateway";
import { notificationMethods } from "./notification-service";
import { orderBookingMcpMethods, orderBookingMethods } from "./order-booking-service";
import { reviewsDisputesMethods } from "./reviews-disputes-service";
import { userServiceMcpMethods, userServiceMethods } from "./user-service";
import { vendorServiceMethods } from "./vendor-service";
import { walletPaymentsMethods } from "./wallet-payments-service";

export * from "./define";
export * from "./web-api";
export * from "./admin-service";
export * from "./analytics-service";
export * from "./auth-security-service";
export * from "./catalogue-quotes-service";
export * from "./delivery-service";
export * from "./mcp-connector-service";
export * from "./messaging-gateway";
export * from "./notification-service";
export * from "./order-booking-service";
export * from "./reviews-disputes-service";
export * from "./user-service";
export * from "./vendor-service";
export * from "./wallet-payments-service";
// The r2-backup platform Worker (D-061): not a service, so outside RPC below.
export * from "./r2-backup";

/** Every RPC method, by service. */
export const RPC = {
  "admin-service": adminServiceMethods,
  "analytics-service": analyticsServiceMethods,
  "auth-security-service": authSecurityMethods,
  "catalogue-quotes-service": catalogueQuotesMethods,
  "delivery-service": deliveryServiceMethods,
  "mcp-connector-service": mcpConnectorMethods,
  "messaging-gateway": messagingGatewayMethods,
  "notification-service": notificationMethods,
  "order-booking-service": orderBookingMethods,
  "reviews-disputes-service": reviewsDisputesMethods,
  "user-service": userServiceMethods,
  "vendor-service": vendorServiceMethods,
  "wallet-payments-service": walletPaymentsMethods,
} as const;

/** Every method as a list, for anything that walks the registry (api-gateway's route table, tests). */
export const ALL_METHODS: readonly MethodDef[] = Object.values(RPC).flatMap((methods) =>
  Object.values(methods as Record<string, MethodDef>),
);

/**
 * Meta Muse's doors (docs/ALGORITHMS.md §24): the methods whose shape is narrower on the connector's
 * `McpApi` entrypoint than for their other callers. The same methods as in `RPC`, not more of them.
 */
export const MCP_DOORS = {
  "order-booking-service": orderBookingMcpMethods,
  "user-service": userServiceMcpMethods,
} as const;
