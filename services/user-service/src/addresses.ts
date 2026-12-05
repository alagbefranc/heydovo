import type { userServiceMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { changeable, updated } from "./accounts";
import { isFrozen, keyedWrite, live, SYSTEM, userActor } from "./deps";
import type { Deps } from "./deps";
import { isUuid, uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { AddressRow } from "./store";

/**
 * Addresses: geocoded (Mapbox, permanent mode, D-103, src/mapbox.ts), checked against the served
 * area (admin-service's launch regions), refused while Frozen (§18). Outside the area: the user
 * goes on the waitlist (by postal prefix) and the answer is NOT_SERVED (§10).
 */

type In<M extends keyof typeof userServiceMethods> = z.output<
  (typeof userServiceMethods)[M]["input"]
>;

const savedOf = (a: AddressRow) => ({
  addressId: a.id,
  ...(a.label === undefined ? {} : { label: a.label }),
  address: {
    line1: a.line1,
    ...(a.line2 === undefined ? {} : { line2: a.line2 }),
    city: a.city,
    province: a.province,
    postalCode: a.postalCode,
    country: "CA" as const,
    point: { lat: a.lat, lng: a.lng },
    ...(a.deliveryNotes === undefined ? {} : { notes: a.deliveryNotes }),
  },
  isDefault: a.isDefault,
});

export async function addAddress(deps: Deps, input: In<"addAddress">, correlationId: string) {
  const actor = userActor(input.userId);
  const ready = async () => {
    // A plain read (no lock) in a read-only transaction; `work` locks and checks again.
    const user = await deps.store.tx(actor, async (tx) => {
      const found = live(await tx.user(input.userId));
      if (isFrozen(found)) throw refuse("ACCOUNT_FROZEN");
      return found;
    });
    if (deps.geocoder === undefined) throw new Error("no geocoder configured");
    const found = await deps.geocoder.geocode(
      input.address,
      user.language,
      deps.logger(correlationId),
    );
    if (found === undefined) throw refuse("VALIDATION_FAILED");
    if (!(await deps.servedArea.contains(found.point))) {
      // As system: only system reads the waitlist, and its ON CONFLICT needs that (pgTAP 19).
      await deps.store.tx(
        SYSTEM,
        (tx) => tx.addToWaitlist(input.userId, input.address.postalCode.slice(0, 3)),
        "write",
      );
      throw refuse("NOT_SERVED");
    }
    return found;
  };
  return keyedWrite(deps, {
    actor,
    method: "addAddress",
    input,
    userId: input.userId,
    prepare: ready,
    work: async (tx, found) => {
      const user = await changeable(tx, input.userId);
      const first = (await tx.addresses(user.id, undefined, 1)).length === 0;
      const row: AddressRow = {
        id: uuidv7(deps.now()),
        userId: user.id,
        label: input.label,
        line1: input.address.line1,
        line2: input.address.line2,
        city: input.address.city,
        province: input.address.province,
        postalCode: input.address.postalCode,
        lat: found.point.lat,
        lng: found.point.lng,
        providerPlaceId: found.placeId,
        deliveryNotes: input.address.notes,
        // The first address is the default: there is nothing else to deliver to.
        isDefault: input.makeDefault || first,
        createdAt: new Date(deps.now()),
      };
      // Inserted as not default, then made the only default (one default per user, 0019's index).
      await tx.insertAddress({ ...row, isDefault: false });
      if (row.isDefault) await tx.setDefaultAddress(user.id, row.id);
      await updated(
        tx,
        deps,
        user.id,
        row.isDefault ? ["addresses", "defaultAddress"] : ["addresses"],
        correlationId,
        input.idempotencyKey,
      );
      return savedOf(row);
    },
  });
}

export const listAddresses = (deps: Deps, input: In<"listAddresses">) =>
  deps.store.tx(userActor(input.userId), async (tx) => {
    live(await tx.user(input.userId));
    const after = input.page.cursor;
    if (after !== undefined && !isUuid(after)) throw refuse("VALIDATION_FAILED");
    const rows = await tx.addresses(input.userId, after, input.page.limit + 1);
    const items = rows.slice(0, input.page.limit);
    return {
      items: items.map(savedOf),
      ...(rows.length > input.page.limit ? { nextCursor: items.at(-1)?.id } : {}),
    };
  });

/**
 * order-booking's read of the one address chosen for an order (D-133), with its point; never the
 * list. NOT_FOUND for an unknown or closed user or an address not that user's. A Frozen or
 * suspended user is answered, so an order in progress can finish.
 */
export const getDeliveryAddress = (deps: Deps, input: In<"getDeliveryAddress">) =>
  deps.store.tx(userActor(input.userId), async (tx) => {
    live(await tx.user(input.userId));
    const row = await tx.address(input.userId, input.addressId);
    if (row === undefined) throw refuse("NOT_FOUND");
    return savedOf(row).address;
  });

export const setDefaultAddress = (
  deps: Deps,
  input: In<"setDefaultAddress">,
  correlationId: string,
) =>
  keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "setDefaultAddress",
    input,
    userId: input.userId,
    work: async (tx) => {
      const user = await changeable(tx, input.userId);
      if ((await tx.address(user.id, input.addressId)) === undefined) throw refuse("NOT_FOUND");
      await tx.setDefaultAddress(user.id, input.addressId);
      await updated(tx, deps, user.id, ["defaultAddress"], correlationId, input.idempotencyKey);
      return { ok: true as const };
    },
  });
