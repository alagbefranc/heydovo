import { authSecurityMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { MAX_PIN_TRIES } from "../src/pins";
import type { ResetCheckSource } from "../src/pins";
import { RESET_RACE_MS, VAULT_PASS_MINUTES } from "../src/vault";
import { pinStateFromTable } from "../src/sources";
import { addLink, block, meta, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { fakeHasher, pinRow } from "./pin-helpers";

/**
 * The Vault page's PIN and its one-time passes (D-156 items 3, 6, 9 to 13; docs/ALGORITHMS.md §6 to
 * §8): `verifyVaultPin` (a `vault` link), `redeemVaultPass` (the wallet's) and `getVaultChangeState`
 * (the card-saving webhook's read), through the handler frame. The hasher is the counting fake
 * (test/pin-helpers.ts), so a test can prove a refusal spent no hashing.
 */

const PHONE = "+14165550173";
const PIN = "482913";
const NEW_PIN = "730591";
const MIN = 60_000;
// The card a pin_approve approval names (D-156, owner amendment 2026-12-07, item 5).
const CARD = uuidv7();
const HOUR = 60 * MIN;
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

async function deps(options: { resetChecks?: ResetCheckSource } = {}): Promise<TestDeps> {
  const d = await testDeps({
    profile: { locale: "en", firstName: "Ama", phoneE164: PHONE },
    ...options,
  });
  d.pinStates = pinStateFromTable(d.pinStore);
  return d;
}

function withPin(d: TestDeps, overrides: Parameters<typeof pinRow>[2] = {}): string {
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN, overrides));
  return userId;
}

/** A live `vault` link (15 minutes) for the user. */
async function vaultLink(d: TestDeps, userId: string, minutesLeft = 15) {
  return addLink(d.store, {
    userId,
    purpose: "vault",
    ...noRef,
    expiresAt: new Date(d.clock.now() + minutesLeft * MIN),
  });
}

const passingReset: ResetCheckSource = {
  factorPassed: () => Promise.resolve(true),
  useFactor: () => Promise.resolve(true),
  simChange: () => Promise.resolve("clean"),
};

/** A PIN reset through the `pin_reset` page, its factor passing. */
async function resetPin(d: TestDeps, userId: string): Promise<void> {
  const { token } = await addLink(d.store, {
    userId,
    purpose: "pin_reset",
    ...noRef,
    expiresAt: new Date(d.clock.now() + 30 * MIN),
  });
  await createHandlers(d).setPin({ token, pin: NEW_PIN, pinConfirm: NEW_PIN }, meta());
}

const failures = (d: TestDeps, userId: string): number =>
  d.pinStore.pins.get(userId)?.failedAttempts ?? -1;

describe("verifyVaultPin (D-156)", () => {
  it("a right PIN mints a 5-minute pass bound to the user, the action and the card, keeping only its hash; the link stays usable", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { token, link } = await vaultLink(d, userId);
    const h = createHandlers(d);
    const cardId = uuidv7();

    const out = await h.verifyVaultPin({ token, pin: PIN, action: "remove_card", cardId }, meta());
    expect(authSecurityMethods.verifyVaultPin.output.safeParse(out).success).toBe(true);
    const { vaultPass, expiresAt } = out;
    expect(vaultPass).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(new Date(NOW + VAULT_PASS_MINUTES * MIN).toISOString());
    expect(VAULT_PASS_MINUTES).toBe(5);
    expect(d.pinStore.vaultPasses).toHaveLength(1);
    expect(d.pinStore.vaultPasses[0]).toMatchObject({
      passHash: await sha256HexOf(vaultPass),
      linkId: link.id,
      userId,
      action: "remove_card",
      cardId,
      expiresAt: new Date(NOW + 5 * MIN),
      redeemedAt: undefined,
      voidedAt: undefined,
    });
    expect(JSON.stringify(d.pinStore.vaultPasses)).not.toContain(vaultPass);
    // A PIN never marks a vault link used (D-091 item 2, D-156 item 3).
    expect(link.usedAt).toBeUndefined();
    expect(d.pinStore.pins.get(userId)).toMatchObject({
      failedAttempts: 0,
      lastVerifiedAt: new Date(NOW),
      lastSpendAt: undefined,
    });
    // Not a spend: no approval and no pin.verified.
    expect(d.pinStore.approvals).toHaveLength(0);
    expect(d.pinStore.outbox.map((e) => e.type)).not.toContain("pin.verified");

    // The link serves the next PIN too: a new pass each time.
    const again = await h.verifyVaultPin({ token, pin: PIN, action: "open" }, meta());
    expect((again as { vaultPass: string }).vaultPass).not.toBe(vaultPass);
    expect(d.pinStore.vaultPasses).toHaveLength(2);
    expect(d.hasher.verifies).toBe(2);
  });

  it("a wrong PIN counts toward the lock, every try, a repeat included (item 9)", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { token } = await vaultLink(d, userId);
    const h = createHandlers(d);
    const input = { token, pin: "000000", action: "open" };
    for (let i = 1; i < MAX_PIN_TRIES; i += 1) {
      await expect(h.verifyVaultPin(input, meta())).rejects.toMatchObject({
        code: "PIN_INCORRECT",
      });
      expect(failures(d, userId)).toBe(i);
    }
    await expect(h.verifyVaultPin(input, meta())).rejects.toMatchObject({ code: "PIN_LOCKED" });
    expect(d.pinStore.pins.get(userId)?.lockedAt).toEqual(new Date(NOW));
    expect(d.pinStore.outbox.map((e) => e.type)).toEqual([
      "pin.failed",
      "pin.failed",
      "pin.failed",
      "pin.failed",
      "security.block_set",
      "pin.locked",
    ]);
    expect(d.pinStore.vaultPasses).toHaveLength(0);
  });

  it("a locked PIN or one needing a reset refuses every action before any hash (item 6)", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const locked = withPin(d, { failedAttempts: 5, lockedAt: new Date(NOW - HOUR) });
    const needsReset = withPin(d, { resetRequiredAt: new Date(NOW - HOUR) });
    for (const [userId, code] of [
      [locked, "PIN_LOCKED"],
      [needsReset, "PIN_RESET_REQUIRED"],
    ] as const) {
      const { token } = await vaultLink(d, userId);
      for (const action of ["open", "add_card"]) {
        await expect(h.verifyVaultPin({ token, pin: PIN, action }, meta())).rejects.toMatchObject({
          code,
        });
      }
    }
    expect(d.hasher.verifies).toBe(0);
    expect(d.pinStore.vaultPasses).toHaveLength(0);
  });

  it("refuses a change before any hash while read-only (frozen, SIM change, a long-inactive reset awaiting support, 24 hours after a reset); opens only under a freeze or the cap (items 14 and 15)", async () => {
    const d = await deps();
    const h = createHandlers(d);
    // A SIM-change block and a reset after 90+ days waiting for support (no end) keep the Vault
    // closed, opening included: it shows the answers to support's identity check (item 15).
    const cases = [
      ["frozen", "ACCOUNT_FROZEN", true],
      ["sim_change", "BLOCKED", false],
      ["inactive_reset", "BLOCKED", false],
      ["post_reset_cap", "PIN_RESET_HOLD", true],
    ] as const;
    for (const [kind, code, opens] of cases) {
      const userId = withPin(d);
      const noEnd = kind === "frozen" || kind === "inactive_reset";
      d.store.blocks.push(block({ kind, subjectId: userId, until: noEnd ? undefined : new Date(NOW + HOUR) }));
      const { token } = await vaultLink(d, userId);
      const before = d.hasher.verifies;
      for (const change of [{ action: "add_card" }, { action: "set_default", cardId: uuidv7() }, { action: "remove_card", cardId: uuidv7() }]) {
        await expect(h.verifyVaultPin({ token, pin: PIN, ...change }, meta())).rejects.toMatchObject({ code });
      }
      if (opens) {
        expect(d.hasher.verifies).toBe(before);
        await expect(h.verifyVaultPin({ token, pin: PIN, action: "open" }, meta())).resolves.toMatchObject({ vaultPass: expect.any(String) as unknown });
      } else {
        await expect(h.verifyVaultPin({ token, pin: PIN, action: "open" }, meta())).rejects.toMatchObject({ code: "BLOCKED" });
        expect(d.hasher.verifies).toBe(before);
        expect(failures(d, userId)).toBe(0);
      }
    }
    // A block that ended no longer makes it read-only.
    const userId = withPin(d);
    d.store.blocks.push(block({ kind: "post_reset_cap", subjectId: userId, until: new Date(NOW - MIN) }));
    const { token } = await vaultLink(d, userId);
    await expect(h.verifyVaultPin({ token, pin: PIN, action: "add_card" }, meta())).resolves.toMatchObject({ vaultPass: expect.any(String) as unknown });
  }); // prettier-ignore

  it("only a live vault link: another purpose is LINK_INVALID, an expired one LINK_EXPIRED, a voided one LINK_USED; a card names exactly where the action needs one", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const approve = await addLink(d.store, { userId, purpose: "pin_approve", expiresAt: new Date(NOW + 10 * MIN) });
    await expect(h.verifyVaultPin({ token: approve.token, pin: PIN, action: "open" }, meta())).rejects.toMatchObject({ code: "LINK_INVALID" });
    const expired = await vaultLink(d, userId, 0);
    await expect(h.verifyVaultPin({ token: expired.token, pin: PIN, action: "open" }, meta())).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    const voided = await vaultLink(d, userId);
    voided.link.usedAt = new Date(NOW - MIN);
    await expect(h.verifyVaultPin({ token: voided.token, pin: PIN, action: "open" }, meta())).rejects.toMatchObject({ code: "LINK_USED" });
    const { token } = await vaultLink(d, userId);
    await expect(h.verifyVaultPin({ token, pin: PIN, action: "set_default" }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(h.verifyVaultPin({ token, pin: PIN, action: "open", cardId: uuidv7() }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(d.hasher.verifies).toBe(0);
  }); // prettier-ignore

  it("re-hashes a PIN kept under an older pepper", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { token } = await vaultLink(d, userId);
    d.pinHasher = fakeHasher(2);
    await createHandlers(d).verifyVaultPin({ token, pin: PIN, action: "open" }, meta());
    expect(d.pinStore.pins.get(userId)).toMatchObject({
      pepperVersion: 2,
      pinHash: `fake:v2:${PIN}`,
    });
  });
});

describe("a vault link's wrong tries (D-156 items 10 and 13)", () => {
  it("stay in the count after a right PIN until the link expires, whichever page the right PIN was typed on", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const { token } = await vaultLink(d, userId);
    for (let i = 0; i < 3; i += 1) {
      await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    }
    await h.verifyVaultPin({ token, pin: PIN, action: "open" }, meta());
    expect(failures(d, userId)).toBe(3);
    // A right PIN on the approve page keeps them too.
    const approve = await addLink(d.store, { userId, purpose: "pin_approve", expiresAt: new Date(NOW + 10 * MIN), otpVerifiedAt: new Date(NOW - 1000) });
    await expect(h.verifyPin({ token: approve.token, pin: PIN, savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
    expect(failures(d, userId)).toBe(3);
    // So the link gives at most 4 wrong tries that do not lock: the fifth locks.
    await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_LOCKED" });
  }); // prettier-ignore

  it("once the link expires, a right PIN clears them as any other try", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const { token } = await vaultLink(d, userId);
    await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    d.clock.advance(16 * MIN);
    const next = await vaultLink(d, userId);
    await h.verifyVaultPin({ token: next.token, pin: PIN, action: "open" }, meta());
    expect(failures(d, userId)).toBe(0);
  }); // prettier-ignore

  it("links live at the same time share the count", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const a = await vaultLink(d, userId);
    const b = await vaultLink(d, userId);
    for (const token of [a.token, a.token, b.token, b.token]) {
      await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    }
    await h.verifyVaultPin({ token: b.token, pin: PIN, action: "open" }, meta());
    expect(failures(d, userId)).toBe(4);
    await expect(h.verifyVaultPin({ token: a.token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_LOCKED" });
  }); // prettier-ignore

  it("a PIN reset clears them, so a link still live gives up to 4 more against the new PIN", async () => {
    const d = await deps({ resetChecks: passingReset });
    const h = createHandlers(d);
    const userId = withPin(d, { lastVerifiedAt: new Date(NOW - HOUR) });
    const { token } = await vaultLink(d, userId);
    for (let i = 0; i < 4; i += 1) {
      await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    }
    await resetPin(d, userId);
    expect(failures(d, userId)).toBe(0);
    await h.verifyVaultPin({ token, pin: NEW_PIN, action: "open" }, meta());
    expect(failures(d, userId)).toBe(0);
    for (let i = 0; i < 4; i += 1) {
      await expect(h.verifyVaultPin({ token, pin: "000000", action: "open" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    }
    expect(d.pinStore.pins.get(userId)?.lockedAt).toBeUndefined();
  }); // prettier-ignore
});

describe("redeemVaultPass (D-156)", () => {
  async function pass(d: TestDeps, userId: string, action = "open", cardId?: string) {
    const { token } = await vaultLink(d, userId);
    const input = { token, pin: PIN, action, ...(cardId === undefined ? {} : { cardId }) };
    const out = (await createHandlers(d).verifyVaultPin(input, meta())) as { vaultPass: string };
    const bound = { userId, action, ...(cardId === undefined ? {} : { cardId }) };
    return { vaultPass: out.vaultPass, bound };
  }

  it("says yes once; the same key answers again only within the pass's 5 minutes; another key does not", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const { vaultPass, bound } = await pass(d, userId, "set_default", uuidv7());
    const input = { vaultPass, bound, idempotencyKey: "vault:set-default-1" };
    await expect(h.redeemVaultPass(input, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemVaultPass(input, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemVaultPass({ ...input, idempotencyKey: "vault:set-default-2" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect(d.pinStore.vaultPasses[0]).toMatchObject({ redeemedAt: new Date(NOW), redeemKey: "vault:set-default-1" });
    d.clock.advance(5 * MIN);
    await expect(h.redeemVaultPass(input, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore

  it("refuses a pass bound to another user, action or card, an unknown one and one past its 5 minutes", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const cardId = uuidv7();
    const { vaultPass, bound } = await pass(d, userId, "remove_card", cardId);
    const key = "vault:remove-1";
    for (const wrong of [
      { ...bound, userId: uuidv7() },
      { ...bound, action: "set_default" },
      { ...bound, cardId: uuidv7() },
    ]) {
      await expect(h.redeemVaultPass({ vaultPass, bound: wrong, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    }
    const unknown = "A".repeat(43);
    await expect(h.redeemVaultPass({ vaultPass: unknown, bound, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    d.clock.advance(5 * MIN);
    await expect(h.redeemVaultPass({ vaultPass, bound, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(h.redeemVaultPass({ vaultPass, bound }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  }); // prettier-ignore

  it("refuses every action once the PIN is locked or needs a reset since the PIN (item 6)", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const open = await pass(d, userId);
    const pin = d.pinStore.pins.get(userId);
    if (pin === undefined) throw new Error("no PIN");
    pin.resetRequiredAt = new Date(NOW);
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    pin.resetRequiredAt = undefined;
    Object.assign(pin, { failedAttempts: 5, lockedAt: new Date(NOW) });
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore

  it("a PIN reset voids every live pass (item 11)", async () => {
    const d = await deps({ resetChecks: passingReset });
    const h = createHandlers(d);
    const userId = withPin(d, { lastVerifiedAt: new Date(NOW - HOUR) });
    const open = await pass(d, userId);
    const add = await pass(d, userId, "add_card");
    await resetPin(d, userId);
    expect(d.pinStore.vaultPasses.every((p) => p.voidedAt !== undefined)).toBe(true);
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(h.redeemVaultPass({ ...add, idempotencyKey: "vault:add-1" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore

  it("a PIN reset also ends a redeemed pass's same-key retry (item 11: the PIN was reset since)", async () => {
    const d = await deps({ resetChecks: passingReset });
    const h = createHandlers(d);
    const userId = withPin(d, { lastVerifiedAt: new Date(NOW - HOUR) });
    const open = await pass(d, userId);
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).resolves.toEqual({ approved: true });
    await resetPin(d, userId);
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore

  it("refuses a change once the Vault became read-only since the PIN; opening still redeems under a freeze or the cap, never under a SIM-change block or a long-inactive reset (item 15)", async () => {
    for (const [kind, opens] of [["frozen", true], ["sim_change", false], ["inactive_reset", false], ["post_reset_cap", true]] as const) {
      const d = await deps();
      const h = createHandlers(d);
      const userId = withPin(d);
      const open = await pass(d, userId);
      const add = await pass(d, userId, "add_card");
      const noEnd = kind === "frozen" || kind === "inactive_reset";
      d.store.blocks.push(block({ kind, subjectId: userId, setAt: new Date(NOW), until: noEnd ? undefined : new Date(NOW + HOUR) }));
      await expect(h.redeemVaultPass({ ...add, idempotencyKey: "vault:add-1" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      const opened = h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta());
      await (opens ? expect(opened).resolves.toEqual({ approved: true }) : expect(opened).rejects.toMatchObject({ code: "APPROVAL_INVALID" }));
    }
  }); // prettier-ignore

  it("several passes live at once each redeem; none voids another", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    const open = await pass(d, userId);
    const add = await pass(d, userId, "add_card");
    await expect(h.redeemVaultPass({ ...add, idempotencyKey: "vault:add-1" }, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemVaultPass({ ...open, idempotencyKey: "vault:open-1" }, meta())).resolves.toEqual({ approved: true });
  }); // prettier-ignore
});

describe("getVaultChangeState (D-156 item 12)", () => {
  const since = new Date(NOW - 10 * MIN).toISOString();

  it("true while nothing stops a change; false with no PIN", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    await expect(h.getVaultChangeState({ userId, since }, meta())).resolves.toEqual({ mayChange: true });
    await expect(h.getVaultChangeState({ userId: uuidv7(), since }, meta())).resolves.toEqual({ mayChange: false });
    await expect(h.getVaultChangeState({ userId }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  }); // prettier-ignore

  it("false while the Vault is read-only right now or the PIN is locked or needs a reset", async () => {
    const d = await deps();
    const h = createHandlers(d);
    for (const kind of ["frozen", "sim_change", "inactive_reset", "post_reset_cap"] as const) {
      const userId = withPin(d);
      const noEnd = kind === "frozen" || kind === "inactive_reset";
      d.store.blocks.push(block({ kind, subjectId: userId, until: noEnd ? undefined : new Date(NOW + HOUR) }));
      await expect(h.getVaultChangeState({ userId, since }, meta())).resolves.toEqual({ mayChange: false });
    }
    const locked = withPin(d, { failedAttempts: 5, lockedAt: new Date(NOW - HOUR) });
    const needsReset = withPin(d, { resetRequiredAt: new Date(NOW - HOUR) });
    for (const userId of [locked, needsReset]) {
      await expect(h.getVaultChangeState({ userId, since }, meta())).resolves.toEqual({ mayChange: false });
    }
  }); // prettier-ignore

  it("false when the PIN was reset after `since`, even once the 24 hours are over; true for a reset before it", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const after = withPin(d, { resetAt: new Date(NOW - 5 * MIN) });
    await expect(h.getVaultChangeState({ userId: after, since }, meta())).resolves.toEqual({ mayChange: false });
    const before = withPin(d, { resetAt: new Date(NOW - 26 * HOUR) });
    await expect(h.getVaultChangeState({ userId: before, since }, meta())).resolves.toEqual({ mayChange: true });
    // A reset in the same instant as `since` counts as after it: the wallet takes `since` before
    // it redeems its add_card pass, so a reset at that very time still stops the card.
    const same = withPin(d, { resetAt: new Date(since) });
    await expect(h.getVaultChangeState({ userId: same, since }, meta())).resolves.toEqual({ mayChange: false });
  }); // prettier-ignore

  // The final review's L1: a reset's time is taken when its transaction begins, before the slow
  // PIN hashing, and the wallet's clock may run ahead of the database's, so a reset racing the
  // add_card pass's redemption can be stamped a little before `since`. It still counts: no setup
  // can begin while the post-reset cap keeps the Vault read-only (at least an hour, the setting's
  // minimum). One millisecond further back, with no cap left, the Vault may change again.
  it("false for a reset stamped up to RESET_RACE_MS before `since`, even once the cap is over; true just beyond", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const at = (ms: number) => withPin(d, { resetAt: new Date(new Date(since).getTime() - ms) });
    await expect(h.getVaultChangeState({ userId: at(30_000), since }, meta())).resolves.toEqual({ mayChange: false });
    await expect(h.getVaultChangeState({ userId: at(RESET_RACE_MS), since }, meta())).resolves.toEqual({ mayChange: false });
    await expect(h.getVaultChangeState({ userId: at(RESET_RACE_MS + 1), since }, meta())).resolves.toEqual({ mayChange: true });
    expect(RESET_RACE_MS).toBeLessThan(HOUR);
  }); // prettier-ignore

  it("reads the blocks of the PIN's own person, whatever the case of the id it is given", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = withPin(d);
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    await expect(h.getVaultChangeState({ userId: userId.toUpperCase(), since }, meta())).resolves.toEqual({ mayChange: false });
  }); // prettier-ignore
});

describe("the freeze rule (D-156 readings)", () => {
  it("a freeze does not void a vault link: the Vault stays readable", async () => {
    const d = await deps();
    const userId = withPin(d);
    const vault = await vaultLink(d, userId);
    const notMe = await addLink(d.store, { userId, purpose: "not_me", ...noRef, expiresAt: new Date(NOW + 72 * HOUR) });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    expect(vault.link.usedAt).toBeUndefined();
    await expect(createHandlers(d).resolveLink({ token: vault.token }, meta())).resolves.toMatchObject({ purpose: "vault", otpRequired: false });
  }); // prettier-ignore
});
