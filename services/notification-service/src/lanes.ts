import { EVENTS } from "@heydovo/contracts";

/**
 * What each of this service's queues may carry, read before anything else. The queues are unsigned,
 * so who may send to one is what an event is trusted by (docs/THREAT_MODEL.md):
 * - what only auth-security or the wallet publishes (`pin.reset`, `refund.issued`…) comes on that
 *   sender's private lane, `heydovo-<env>-notification-service-from-…`, which only they can send to
 *   (D-058), and a lane carries nothing else. The lanes are not consumed yet (CLAUDE.md, Open);
 * - the inbox takes only what the contract sends here: an unknown type, or one meant for another
 *   service, is refused, so a wrong message shows in the dead-letter queue (D-211).
 */
const LANES: Readonly<Record<string, string>> = {
  "auth-security-service": "-from-auth-security",
  "wallet-payments-service": "-from-wallet",
};

type Type = keyof typeof EVENTS;

/** A message's type when the contract has it; never a body's own text. */
export function contractType(body: unknown): Type | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  return typeof type === "string" && Object.hasOwn(EVENTS, type) ? (type as Type) : undefined;
}

export function misplaced(
  queue: string,
  body: unknown,
): "wrong_queue" | "not_sent_here" | undefined {
  const type = contractType(body);
  if (type === undefined) return "not_sent_here";
  const { producers, consumers } = EVENTS[type] as {
    producers: readonly string[];
    consumers: readonly string[];
  };
  if (!consumers.includes("notification-service")) return "not_sent_here";
  const lane = producers.length === 1 ? LANES[producers[0] ?? ""] : undefined;
  const here = Object.values(LANES).find((suffix) => queue.endsWith(suffix));
  return lane === here ? undefined : "wrong_queue";
}
