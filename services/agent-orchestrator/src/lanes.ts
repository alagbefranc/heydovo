import { EVENTS } from "@heydovo/contracts";

/**
 * The private lanes (D-058, infra/terraform/modules/platform/private-lanes.json): auth-security and
 * the wallet publish this service's events only to `heydovo-<env>-agent-orchestrator-from-…`,
 * which only they can send to (infra/bindings/allow-list.json). An event only one of them produces
 * (pin.*, payment.*, refund.issued…) is taken only from its sender's lane, and a lane carries
 * nothing else; anything else, a type no contract names and a body with no type belong on the
 * inbox. order-booking-service and user-service apply the same rule (their src/events.ts).
 */
const LANES: Readonly<Record<string, string>> = {
  "auth-security-service": "-from-auth-security",
  "wallet-payments-service": "-from-wallet",
};

export function onItsQueue(queue: string, body: unknown): boolean {
  const type = (body as { type?: unknown } | null)?.type;
  const def =
    typeof type === "string" && Object.hasOwn(EVENTS, type)
      ? (EVENTS[type as keyof typeof EVENTS] as { producers: readonly string[] })
      : undefined;
  const only = def?.producers.length === 1 ? def.producers[0] : undefined;
  const lane = only === undefined ? undefined : LANES[only];
  return lane === Object.values(LANES).find((suffix) => queue.endsWith(suffix));
}

/**
 * One of the private lanes. Its events (PIN and payment notices) are retried 60 seconds apart when
 * handling them fails, about 4 minutes over the 5 deliveries, as D-158 item 5's wait: a short outage
 * must not dead-letter a `pin.locked` whose reset link then blocks a new one for its 30 minutes.
 */
export function isLane(queue: string): boolean {
  return Object.values(LANES).some((suffix) => queue.endsWith(suffix));
}
