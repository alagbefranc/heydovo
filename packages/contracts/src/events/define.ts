import { z } from "zod";

import type { ServiceName } from "../common/services";
import { Envelope } from "./envelope";

/** Where a shape came from: written in the docs, designed in this package, or part of each. */
export type ShapeOrigin = "documented" | "designed" | "mixed";

/**
 * `draft` until the owning service is built: the shape may still change after review.
 * `stable` is published: it never changes; a change is a new version alongside the old one.
 */
export type ContractStatus = "draft" | "stable";

export interface EventSpec<Data extends z.ZodType = z.ZodType> {
  /** Who may publish it. Queue producer bindings are checked against this list (infra). */
  producers: readonly ServiceName[];
  consumers: readonly ServiceName[];
  data: Data;
  /** Fields of `data` a consumer must never log or store (for example a pickup code). */
  sensitive?: readonly string[];
  shape: ShapeOrigin;
  /** An open question for the review table. */
  note?: string;
  status?: ContractStatus;
  version?: number;
}

export interface EventDef<Type extends string = string, Data extends z.ZodType = z.ZodType> {
  type: Type;
  version: number;
  status: ContractStatus;
  producers: readonly ServiceName[];
  consumers: readonly ServiceName[];
  data: Data;
  sensitive: readonly string[];
  shape: ShapeOrigin;
  note: string | undefined;
}

/** Registers a group of events. The key is the event type, for example "order.confirmed". */
export function defineEvents<const Specs extends Record<string, EventSpec>>(
  specs: Specs,
): { readonly [Type in keyof Specs & string]: EventDef<Type, Specs[Type]["data"]> } {
  const out: Record<string, EventDef> = {};
  for (const [type, spec] of Object.entries(specs)) {
    out[type] = {
      type,
      version: spec.version ?? 1,
      status: spec.status ?? "draft",
      producers: spec.producers,
      consumers: spec.consumers,
      data: spec.data,
      sensitive: spec.sensitive ?? [],
      shape: spec.shape,
      note: spec.note,
    };
  }
  return out as { readonly [Type in keyof Specs & string]: EventDef<Type, Specs[Type]["data"]> };
}

/** The full schema of one event: the envelope with this event's type, version and data. */
export function envelopeFor<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
) {
  return Envelope.extend({
    type: z.literal(def.type),
    version: z.literal(def.version),
    data: def.data,
  });
}
