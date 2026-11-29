import { z } from "zod";

import { Actor } from "../common/domain";
import { CorrelationId, IdempotencyKey, IsoUtc, Uuid } from "../common/primitives";

/** `<entity>.<past_tense>`, for example "order.confirmed". The version lives in the envelope. */
export const EventType = z.string().regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/);

/**
 * The envelope of every event (docs/CONTRACTS.md, "Event envelope").
 * Unknown keys are dropped, not rejected, so an old consumer keeps working when a field is added.
 */
export const Envelope = z.object({
  id: Uuid,
  type: EventType,
  version: z.int().min(1),
  occurredAt: IsoUtc,
  correlationId: CorrelationId,
  idempotencyKey: IdempotencyKey,
  actor: Actor,
  data: z.record(z.string(), z.unknown()),
});

export type Envelope = z.infer<typeof Envelope>;
