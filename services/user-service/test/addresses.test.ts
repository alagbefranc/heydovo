import { authSecurityEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { ADDRESS, CENTRE, key, meta, metresBetween, pendingUser, RADIUS_M, setup } from "./helpers";

interface Saved {
  addressId: string;
  isDefault: boolean;
  address: { point: { lat: number; lng: number } };
}

const add = (t: ReturnType<typeof setup>, userId: string, extra: Record<string, unknown> = {}) =>
  t.h.addAddress(
    { userId, address: ADDRESS, idempotencyKey: key(), ...extra },
    meta(),
  ) as Promise<Saved>;

/** A point `metres` due north of the centre. */
const north = (metres: number) => ({ lat: CENTRE.lat + metres / 111_195, lng: CENTRE.lng });

describe("addAddress: geocode and served area", () => {
  it("inside: saved with its point, the first one is the default, geocoded in the user's language", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await t.h.updateProfile({ userId: id, language: "fr", idempotencyKey: key() }, meta());
    const saved = await add(t, id, { label: "home" });
    expect(saved).toMatchObject({
      isDefault: true,
      label: "home",
      address: { point: CENTRE, country: "CA" },
    });
    expect(t.geocodeCalls).toEqual([{ address: ADDRESS, language: "fr" }]);
    expect(t.events("user.updated").at(-1)?.data).toEqual({
      userId: id,
      changedFields: ["addresses", "defaultAddress"],
    });
    const second = await add(t, id);
    expect(second.isDefault).toBe(false);
    const both = await add(t, id, { makeDefault: true });
    expect(t.memory.state.addresses.filter((a) => a.isDefault).map((a) => a.id)).toEqual([
      both.addressId,
    ]);
  });

  it("edge: just inside the boundary is served, just outside is not", async () => {
    const inside = north(RADIUS_M - 50);
    const outside = north(RADIUS_M + 50);
    expect(metresBetween(inside, CENTRE)).toBeLessThan(RADIUS_M);
    expect(metresBetween(outside, CENTRE)).toBeGreaterThan(RADIUS_M);
    const t = setup({ geocoded: inside });
    await expect(add(t, await pendingUser(t))).resolves.toMatchObject({
      address: { point: inside },
    });
    const u = setup({ geocoded: outside });
    await expect(add(u, await pendingUser(u))).rejects.toMatchObject({ code: "NOT_SERVED" });
  });

  it("outside: NOT_SERVED, nothing saved, the user waitlisted by postal prefix only", async () => {
    const t = setup({ geocoded: { lat: 43.6532, lng: -79.3832 } });
    const id = await pendingUser(t);
    await expect(add(t, id)).rejects.toMatchObject({ code: "NOT_SERVED" });
    expect(t.memory.state.addresses).toHaveLength(0);
    expect(t.memory.state.waitlist).toEqual([{ userId: id, postalPrefix: "R3C" }]);
    // Written as system: only system reads the waitlist (its ON CONFLICT needs that, pgTAP 19).
    expect(t.memory.actors.at(-1)).toEqual({ kind: "system" });
    expect(t.events("user.updated")).toHaveLength(0);
  });

  it("no confident match is VALIDATION_FAILED; a failing geocoder or area check is UNAVAILABLE", async () => {
    const t = setup({ geocoded: null });
    const id = await pendingUser(t);
    await expect(add(t, id)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const u = setup();
    u.control.servedFails = true;
    await expect(add(u, await pendingUser(u))).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const v = setup();
    v.deps.geocoder = undefined;
    await expect(add(v, await pendingUser(v))).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(v.lines.join("\n")).not.toContain("Main St");
  });

  it("a retry with the same key geocodes once and answers the same", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const k = key();
    const a = await t.h.addAddress({ userId: id, address: ADDRESS, idempotencyKey: k }, meta());
    const b = await t.h.addAddress({ userId: id, address: ADDRESS, idempotencyKey: k }, meta());
    expect(b).toEqual(a);
    expect(t.geocodeCalls).toHaveLength(1);
    expect(t.memory.state.addresses).toHaveLength(1);
  });

  it("is refused while Frozen, as is setDefaultAddress; listing still works", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const saved = await add(t, id);
    await t.deliver(authSecurityEvents["security.block_set"], {
      subjectType: "user",
      subjectId: id,
      kind: "frozen",
    });
    await expect(add(t, id)).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    expect(t.geocodeCalls).toHaveLength(1);
    await expect(
      t.h.setDefaultAddress(
        { userId: id, addressId: saved.addressId, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    await expect(t.h.listAddresses({ userId: id, page: {} }, meta())).resolves.toMatchObject({
      items: [{ addressId: saved.addressId }],
    });
  });
});

describe("listAddresses and setDefaultAddress", () => {
  it("pages by cursor and refuses a malformed one", async () => {
    const t = setup();
    const id = await pendingUser(t);
    for (let i = 0; i < 3; i += 1) await add(t, id);
    const first = (await t.h.listAddresses({ userId: id, page: { limit: 2 } }, meta())) as {
      items: Saved[];
      nextCursor?: string;
    };
    expect(first.items).toHaveLength(2);
    const rest = (await t.h.listAddresses(
      { userId: id, page: { limit: 2, cursor: first.nextCursor } },
      meta(),
    )) as { items: Saved[]; nextCursor?: string };
    expect(rest.items).toHaveLength(1);
    expect(rest.nextCursor).toBeUndefined();
    await expect(
      t.h.listAddresses({ userId: id, page: { cursor: "x' or 1=1" } }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("another user's address, or none, is NOT_FOUND", async () => {
    const t = setup();
    const a = await pendingUser(t, "+12045550101");
    const b = await pendingUser(t, "+12045550102");
    const saved = await add(t, a);
    await expect(
      t.h.setDefaultAddress(
        { userId: b, addressId: saved.addressId, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      t.h.setDefaultAddress({ userId: a, addressId: uuidv7(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const second = await add(t, a);
    await expect(
      t.h.setDefaultAddress(
        { userId: a, addressId: second.addressId, idempotencyKey: key() },
        meta(),
      ),
    ).resolves.toEqual({ ok: true });
    expect(t.memory.state.addresses.filter((x) => x.isDefault).map((x) => x.id)).toEqual([
      second.addressId,
    ]);
  });
});
