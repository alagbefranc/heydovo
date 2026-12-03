import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { DAY, HOUR, key, meta, pendingUser, setup } from "./helpers";

const A = "ada@example.com";
const B = "ada.new@example.com";

async function saveAndConfirm(t: ReturnType<typeof setup>, userId: string, email: string) {
  const pendingId = uuidv7();
  await t.h.saveEmailAddress({ userId, pendingId, email, idempotencyKey: key() }, meta());
  await t.h.confirmEmailAddress({ userId, pendingId, idempotencyKey: key() }, meta());
  return pendingId;
}

const read = (t: ReturnType<typeof setup>, input: Record<string, unknown>) =>
  t.h.getSecurityEmail(input, meta()) as Promise<{ email: string }>;

describe("the security email (D-096, D-099, D-100)", () => {
  it("pending beside the confirmed one; confirming swaps it in and keeps the old as previous", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const first = await saveAndConfirm(t, id, A);
    const pendingId = uuidv7();
    await expect(
      t.h.saveEmailAddress({ userId: id, pendingId, email: B, idempotencyKey: key() }, meta()),
    ).resolves.toEqual({ saved: true });
    await expect(read(t, { userId: id, which: "confirmed" })).resolves.toEqual({ email: A });
    await expect(read(t, { userId: id, which: "pending", pendingId })).resolves.toEqual({
      email: B,
    });
    await t.h.confirmEmailAddress({ userId: id, pendingId, idempotencyKey: key() }, meta());
    await expect(read(t, { userId: id, which: "confirmed" })).resolves.toEqual({ email: B });
    // Kept, never on a clock: still there a month on.
    t.advance(30 * DAY);
    await t.h.runDaily(uuidv7());
    await expect(read(t, { userId: id, which: "previous" })).resolves.toEqual({ email: A });
    expect(first).not.toBe(pendingId);
  });

  it("a newer pending replaces an older one; confirming an unknown pending is NOT_FOUND", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const old = uuidv7();
    await t.h.saveEmailAddress(
      { userId: id, pendingId: old, email: A, idempotencyKey: key() },
      meta(),
    );
    await t.h.saveEmailAddress(
      { userId: id, pendingId: uuidv7(), email: B, idempotencyKey: key() },
      meta(),
    );
    await expect(
      t.h.confirmEmailAddress({ userId: id, pendingId: old, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state.emails.map((e) => e.email)).toEqual([B]);
  });

  it("removing by id drops the confirmed one and confirms the previous again (a cancelled replacement)", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveAndConfirm(t, id, A);
    const replacement = await saveAndConfirm(t, id, B);
    await expect(
      t.h.removeEmailAddress({ userId: id, emailId: replacement, idempotencyKey: key() }, meta()),
    ).resolves.toEqual({ removed: true });
    await expect(read(t, { userId: id, which: "confirmed" })).resolves.toEqual({ email: A });
    await expect(read(t, { userId: id, which: "confirmed", removed: true })).resolves.toEqual({
      email: B,
    });
  });

  it("removing without an id drops every address; each readable 72 hours for the alert, then erased", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveAndConfirm(t, id, A);
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    await expect(read(t, { userId: id, which: "confirmed" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    t.advance(71 * HOUR);
    await expect(read(t, { userId: id, which: "confirmed", removed: true })).resolves.toEqual({
      email: A,
    });
    t.advance(2 * HOUR);
    await expect(read(t, { userId: id, which: "confirmed", removed: true })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.emails).toHaveLength(0);
  });

  it("a dropped address never confirmed is erased at once, not kept 72 hours", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const pendingId = uuidv7();
    await t.h.saveEmailAddress({ userId: id, pendingId, email: A, idempotencyKey: key() }, meta());
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    expect(t.memory.state.emails).toHaveLength(0);
  });

  it("saving an id already used for another address, or no longer pending, is NOT_FOUND", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const save = (pendingId: string, email: string) =>
      t.h.saveEmailAddress({ userId: id, pendingId, email, idempotencyKey: key() }, meta());
    const pendingId = uuidv7();
    await save(pendingId, A);
    await expect(save(pendingId, A)).resolves.toEqual({ saved: true });
    await expect(save(pendingId, B)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await t.h.confirmEmailAddress({ userId: id, pendingId, idempotencyKey: key() }, meta());
    await expect(save(pendingId, A)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    await expect(save(pendingId, A)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state.emails.map((e) => e.email)).toEqual([A]);
  });

  it("a saved address's keyed answer (its hash holds the address) is purged after 72 hours", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await t.h.saveEmailAddress(
      { userId: id, pendingId: uuidv7(), email: A, idempotencyKey: key() },
      meta(),
    );
    const saves = () => [...t.memory.state.keyed.keys()].filter((k) => k.startsWith("saveEmail"));
    t.advance(71 * HOUR);
    await t.h.runDaily(uuidv7());
    expect(saves()).toHaveLength(1);
    t.advance(2 * HOUR);
    await t.h.runDaily(uuidv7());
    expect(saves()).toHaveLength(0);
  });

  it("a retry changes nothing new; a removed:true read never answers a live address", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const k = key();
    const pendingId = uuidv7();
    await t.h.saveEmailAddress({ userId: id, pendingId, email: A, idempotencyKey: k }, meta());
    await t.h.saveEmailAddress({ userId: id, pendingId, email: A, idempotencyKey: k }, meta());
    expect(t.memory.state.emails).toHaveLength(1);
    await expect(
      read(t, { userId: id, which: "pending", pendingId, removed: true }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("never in a profile, an event or a log", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveAndConfirm(t, id, A);
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    await expect(
      t.h.saveEmailAddress(
        { userId: uuidv7(), pendingId: uuidv7(), email: A, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const profile = await t.h.getById({ userId: id }, meta());
    expect(JSON.stringify([profile, t.memory.state.events, t.lines])).not.toContain("example.com");
  });
});
