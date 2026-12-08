import { uuidv7 } from "./lib/ids";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import type { Actor, PrefKind } from "./store";

/**
 * The vendor portal's methods (VendorPortalApi; api-gateway with a vendor session, the actor built
 * by the gateway, docs/AUTH.md §6): the signed-in staff member's push subscriptions and push
 * choices. Each transaction acts as that vendor (RLS: its own vendor's rows) and each statement
 * names the staff member, so nobody reaches a colleague's subscription or choices. A subscription's
 * endpoint is a capability URL: never logged or returned.
 */

interface VendorActorInput {
  id: string;
  vendorId: string;
  role: string;
  vendorStatus: string;
}

const KINDS: readonly PrefKind[] = ["new_order", "security", "payout", "document"];

const asActor = (actor: VendorActorInput): Actor => ({
  kind: "vendor",
  vendorId: actor.vendorId,
  staffId: actor.id,
  role: actor.role,
  status: actor.vendorStatus,
});

export async function savePushSubscription(
  deps: Deps,
  input: {
    actor: VendorActorInput;
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  },
) {
  const { actor, subscription } = input;
  await deps.store.tx(
    asActor(actor),
    (tx) =>
      tx.savePushSubscription({
        id: uuidv7(deps.now()),
        vendorId: actor.vendorId,
        staffId: actor.id,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        createdAt: new Date(deps.now()),
      }),
    "write",
  );
  return { saved: true as const };
}

export async function deletePushSubscription(
  deps: Deps,
  input: { actor: VendorActorInput; endpoint: string },
) {
  const deleted = await deps.store.tx(
    asActor(input.actor),
    (tx) => tx.deletePushSubscription(input.actor.id, input.endpoint),
    "write",
  );
  return { deleted };
}

/** Every kind, on unless the staff member turned it off. */
export async function getPreferences(deps: Deps, input: { actor: VendorActorInput }) {
  const stored = await deps.store.tx(asActor(input.actor), (tx) => tx.preferences(input.actor.id));
  return {
    items: KINDS.map((kind) => ({
      channel: "push" as const,
      kind,
      enabled: stored.find((p) => p.kind === kind)?.enabled ?? true,
    })),
  };
}

/** Security pushes stay on (the step-up hour, D-074): turning them off is VALIDATION_FAILED. */
export async function setPreference(
  deps: Deps,
  input: { actor: VendorActorInput; channel: "push"; kind: PrefKind; enabled: boolean },
) {
  if (input.kind === "security" && !input.enabled) throw refuse("VALIDATION_FAILED");
  const { actor } = input;
  await deps.store.tx(
    asActor(actor),
    (tx) =>
      tx.setPreference({
        vendorId: actor.vendorId,
        staffId: actor.id,
        channel: "push",
        kind: input.kind,
        enabled: input.enabled,
        changedAt: new Date(deps.now()),
      }),
    "write",
  );
  return { channel: "push" as const, kind: input.kind, enabled: input.enabled };
}
