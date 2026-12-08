import { z } from "zod";

import type { Deps } from "./deps";
import { SYSTEM } from "./store";

/**
 * Bounces and complaints (CLAUDE.md, Rules; D-130): Cloudflare Email Service, the only sender,
 * publishes its Email Sending events to a Queue through an event subscription
 * (developers.cloudflare.com/email-service/reference/event-subscriptions). A hard bounce
 * (`cf.email.sending.message.bounced` with `bounce.type: "hard"`) or a complaint
 * (`cf.email.sending.message.complained`) suppresses the address here: only its keyed hash is kept
 * (EMAIL_HASH_KEY, the current version), and no email goes to it again. A soft bounce (Email
 * Service's retries ran out) is not a reason to stop. Every other Email Sending event is
 * acknowledged and ignored. The address, subject and SMTP text in the event are never logged or
 * kept.
 */

const Event = z.object({
  type: z.string().max(100),
  payload: z.object({
    eventId: z.string().min(1).max(200),
    recipient: z.string().min(3).max(320),
    bounce: z.object({ type: z.enum(["hard", "soft"]) }).optional(),
  }),
});

const BOUNCED = "cf.email.sending.message.bounced";
const COMPLAINED = "cf.email.sending.message.complained";

export async function handleEmailEvent(
  deps: Deps,
  body: unknown,
  correlationId: string,
): Promise<"processed" | "ignored" | "invalid"> {
  const type = (body as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !type.startsWith("cf.email.sending.")) return "invalid";
  if (type !== BOUNCED && type !== COMPLAINED) return "ignored";
  const parsed = Event.safeParse(body);
  if (!parsed.success) return "invalid";
  const { payload } = parsed.data;
  if (type === BOUNCED && payload.bounce?.type !== "hard") return "ignored";
  if (deps.hasher === undefined) throw new Error("EMAIL_HASH_KEY is not set");
  const { keyVersion, addressHash } = await deps.hasher.hash(payload.recipient);
  const reason = type === BOUNCED ? "hard_bounce" : "complaint";
  await deps.store.tx(
    SYSTEM,
    (tx) => tx.suppress(keyVersion, addressHash, reason, new Date(deps.now())),
    "write",
  );
  deps.logger(correlationId).info("email_suppressed_added", { reason });
  return "processed";
}
