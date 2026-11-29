import { z } from "zod";

/** The 15 Workers of docs/ARCHITECTURE.md. A caller or producer is always one of these. */
export const ServiceName = z
  .enum([
    "api-gateway",
    "messaging-gateway",
    "agent-orchestrator",
    "user-service",
    "auth-security-service",
    "vendor-service",
    "catalogue-quotes-service",
    "order-booking-service",
    "wallet-payments-service",
    "delivery-service",
    "notification-service",
    "reviews-disputes-service",
    "mcp-connector-service",
    "admin-service",
    "analytics-service",
  ])
  .meta({ id: "ServiceName" });

/** The web apps that reach the API through api-gateway. `apps/website` is static and calls nothing. */
export const WebApp = z
  .enum(["secure-pages", "vendor-portal", "admin-portal"])
  .meta({ id: "WebApp" });

export type ServiceName = z.infer<typeof ServiceName>;
export type WebApp = z.infer<typeof WebApp>;
