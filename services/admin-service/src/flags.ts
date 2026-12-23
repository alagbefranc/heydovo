import { adminServiceEvents } from "@heydovo/contracts";
import type { StaffActor } from "@heydovo/contracts";
import { z } from "zod";

import { auditActor, emit, keyedWrite, staffRole } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import type { FlagRow } from "./store";

/**
 * Feature flags (services/admin-service/CLAUDE.md: rules {cities, percentage, providers}). A flag
 * is on when it is enabled and every rule it has holds; a rule about something the caller did not
 * name does not hold, so a flag never turns on by mistake.
 * No RPC and no cache yet: packages/contracts names neither a flags key in CONFIG_KV nor its shape.
 */

export const FlagRules = z.strictObject({
  cities: z.array(z.string().trim().min(1).max(80)).min(1).max(200).optional(),
  /** The share of people (by id) it is on for. */
  percentage: z.int().min(0).max(100).optional(),
  providers: z
    .array(z.string().regex(/^[a-z][a-z0-9_]{0,59}$/))
    .min(1)
    .max(50)
    .optional(),
});
export type FlagRules = z.infer<typeof FlagRules>;

export interface FlagContext {
  city?: string | undefined;
  provider?: string | undefined;
  /** Whose share of the percentage: a customer's or a vendor's id. */
  subjectId?: string | undefined;
}

const sameCity = (a: string, b: string): boolean =>
  a.trim().toLocaleLowerCase("en-CA") === b.trim().toLocaleLowerCase("en-CA");

/** 0 to 99, the same for the same text every time (FNV-1a, 32 bits). */
function bucket(text: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash % 100;
}

export function flagOn(
  flag: { key: string; enabled: boolean; rules: FlagRules } | undefined,
  context: FlagContext,
): boolean {
  if (!flag?.enabled) return false;
  const { cities, percentage, providers } = flag.rules;
  const { city, provider, subjectId } = context;
  if (cities !== undefined && !cities.some((c) => city !== undefined && sameCity(c, city))) {
    return false;
  }
  if (providers !== undefined && (provider === undefined || !providers.includes(provider))) {
    return false;
  }
  if (percentage === undefined || percentage === 100) return true;
  return subjectId !== undefined && bucket(`${flag.key}:${subjectId}`) < percentage;
}

/** Every flag as it stands. The owner alone (docs/AUTH.md §7). */
export async function listFlags(deps: Deps, input: { actor: StaffActor }): Promise<FlagRow[]> {
  if (input.actor.role !== "owner") throw refuse("FORBIDDEN");
  return deps.store.tx(staffRole(input.actor), (tx) => tx.flags());
}

/** Makes a flag (expected version 0) or replaces what it says, with its audit line and event. */
export async function setFlag(
  deps: Deps,
  input: {
    actor: StaffActor;
    key: string;
    enabled: boolean;
    rules: FlagRules;
    expectedVersion: number;
    idempotencyKey: string;
  },
  correlationId: string,
): Promise<{ version: number }> {
  const { actor, key, enabled, expectedVersion } = input;
  if (actor.role !== "owner") throw refuse("FORBIDDEN");
  const rules = FlagRules.safeParse(input.rules);
  const event = adminServiceEvents["flag.changed"];
  if (!rules.success || !event.data.safeParse({ key }).success) throw refuse("VALIDATION_FAILED");
  return keyedWrite(deps, {
    method: "setFlag",
    input: { ...input },
    work: async (tx) => {
      await tx.lock("flag", key);
      const old = (await tx.flags()).find((flag) => flag.key === key);
      if ((old?.version ?? 0) !== expectedVersion) throw refuse("CONFLICT");
      const at = new Date(deps.now());
      const next = { enabled, rules: rules.data };
      const version = await tx.saveFlag({ key, ...next, updatedBy: actor.id, updatedAt: at });
      await tx.audit({
        actor: auditActor(actor),
        action: "flag.changed",
        targetType: "flag",
        targetId: key,
        before:
          old === undefined
            ? undefined
            : { enabled: old.enabled, rules: old.rules, version: old.version },
        after: { ...next, version },
        correlationId,
        at,
      });
      await emit(tx, deps.now, event, {
        data: { key },
        actor: { kind: "staff", id: actor.id, via: actor.via },
        correlationId,
        idempotencyKey: `flag.changed:${key}:${String(version)}`,
      });
      return { version };
    },
  });
}
