import { authSecurityMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { hasPinParams } from "../src/argon2";
import { createPinHasher } from "../src/pin-hash";
import { APPROVAL_MINUTES, MAX_PIN_TRIES } from "../src/pins";
import type { ResetCheckSource } from "../src/pins";
import type { PinRow } from "../src/pin-store";
import { pinStateFromTable } from "../src/sources";
import type { LinkRow } from "../src/store";
import { addLink, block, meta, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { pinRow, SUMMARY_HASH } from "./pin-helpers";

/**
 * setPin, verifyPin, redeemApproval and getSpendAllowance (docs/ALGORITHMS.md §7, §8, §18;
 * docs/AUTH.md §2; D-004, D-005, D-059, D-060, D-076, D-082), through the handler frame. The hasher
 * is a counting fake here (test/pin-helpers.ts), so a test can prove a refusal spent no hashing;
 * test/argon2.test.ts and test/pin-hash.test.ts cover the real one, and test/entrypoints.test.ts
 * runs the real one through the Worker.
 */

const PHONE = "+14165550173";
const PIN = "482913";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
// The card the approve page names: every pin_approve approval names one (D-156, owner
// amendment 2026-12-07, item 5).
const CARD = uuidv7();

async function deps(options: { resetChecks?: ResetCheckSource } = {}): Promise<TestDeps> {
  const d = await testDeps({
    profile: { locale: "en", firstName: "Ama", phoneE164: PHONE },
    ...options,
  });
  d.pinStates = pinStateFromTable(d.pinStore);
  return d;
}

function withPin(d: TestDeps, userId: string, overrides: Parameters<typeof pinRow>[2] = {}): void {
  d.pinStore.pins.set(userId, pinRow(userId, PIN, overrides));
}

/** A live pin_approve link for a user with a PIN; the one-time code already done unless told. */
async function approveLink(
  d: TestDeps,
  options: { userId?: string; amountCents?: number; otp?: boolean } = {},
) {
  const userId = options.userId ?? uuidv7();
  if (!d.pinStore.pins.has(userId)) withPin(d, userId);
  return addLink(d.store, {
    userId,
    purpose: "pin_approve",
    amountCents: options.amountCents ?? 4250,
    expiresAt: new Date(d.clock.now() + 10 * 60_000),
    otpVerifiedAt: options.otp === false ? undefined : new Date(d.clock.now() - 1000),
  });
}

const passingReset = (sim: "changed" | "clean" | "unavailable" = "clean"): ResetCheckSource => ({
  factorPassed: () => Promise.resolve(true),
  useFactor: () => Promise.resolve(true),
  simChange: () => Promise.resolve(sim),
});

function lastLink(d: TestDeps): LinkRow {
  const link = d.store.links.at(-1);
  if (link === undefined) throw new Error("no link");
  return link;
}

function pinOf(d: TestDeps, userId: string): PinRow {
  const pin = d.pinStore.pins.get(userId);
  if (pin === undefined) throw new Error("no PIN");
  return pin;
}

const types = (d: TestDeps): string[] => d.pinStore.outbox.map((e) => e.type);

describe("verifyPin", () => {
  it("with the right PIN uses the link once and records a one-time approval bound to it", async () => {
    const d = await deps();
    const { token, link } = await approveLink(d);
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({
      ok: true,
    });

    expect(d.store.links[0]?.usedAt).toEqual(new Date(NOW));
    expect(d.pinStore.approvals).toHaveLength(1);
    const approval = d.pinStore.approvals[0];
    expect(approval).toMatchObject({
      linkId: link.id,
      userId: link.userId,
      refType: "order",
      refId: link.refId,
      amountCents: 4250,
      summaryHash: SUMMARY_HASH,
      expiresAt: new Date(NOW + APPROVAL_MINUTES * 60_000),
      redeemedAt: undefined,
    });
    const event = d.pinStore.outbox.find((e) => e.type === "pin.verified");
    const data = event?.data ?? {};
    expect(data).toMatchObject({
      userId: link.userId,
      linkId: link.id,
      refType: "order",
      refId: link.refId,
      amountCents: 4250,
      summaryHash: SUMMARY_HASH,
    });
    // 128 random bits, base64url; only its SHA-256 is kept.
    const id = String(data["approvalId"]);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(approval?.approvalHash).toBe(await sha256HexOf(id));
    expect(JSON.stringify(d.pinStore.approvals)).not.toContain(id);
    expect(event).toMatchObject({ actor: { kind: "user", id: link.userId } });
    const pin = d.pinStore.pins.get(link.userId);
    expect(pin).toMatchObject({ failedAttempts: 0, lastSpendAt: new Date(NOW) });
    expect(d.hasher.verifies).toBe(1);
  });

  it("a wrong PIN counts, leaves the link usable and writes pin.failed", async () => {
    const d = await deps();
    const { token, link } = await approveLink(d);
    await expect(
      createHandlers(d).verifyPin({ token, pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    expect(d.store.links[0]?.usedAt).toBeUndefined();
    expect(d.pinStore.pins.get(link.userId)?.failedAttempts).toBe(1);
    expect(d.pinStore.approvals).toHaveLength(0);
    expect(d.pinStore.outbox.map((e) => [e.type, e.data])).toEqual([
      ["pin.failed", { userId: link.userId, attemptsLeft: 4 }],
    ]);
  });

  it("5 wrong in a row lock the PIN (pin.locked, a locked block); then no hashing at all", async () => {
    const d = await deps();
    const { token, link } = await approveLink(d);
    const h = createHandlers(d);
    for (let i = 1; i < MAX_PIN_TRIES; i += 1) {
      await expect(
        h.verifyPin({ token, pin: "590417", savedCardId: CARD }, meta()),
      ).rejects.toMatchObject({
        code: "PIN_INCORRECT",
      });
    }
    await expect(
      h.verifyPin({ token, pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "PIN_LOCKED",
    });
    expect(d.pinStore.pins.get(link.userId)?.lockedAt).toEqual(new Date(NOW));
    expect(types(d)).toEqual([
      "pin.failed",
      "pin.failed",
      "pin.failed",
      "pin.failed",
      "security.block_set",
      "pin.locked",
    ]);
    expect(d.pinStore.outbox.at(-1)?.data).toEqual({ userId: link.userId, attemptsLeft: 0 });
    expect(d.store.blocks.map((b) => [b.kind, b.subjectId])).toEqual([["locked", link.userId]]);

    const verifies = d.hasher.verifies;
    for (const pin of [PIN, "590417"]) {
      await expect(h.verifyPin({ token, pin, savedCardId: CARD }, meta())).rejects.toMatchObject({
        code: "PIN_LOCKED",
      });
    }
    expect(d.hasher.verifies).toBe(verifies);
    expect(d.pinStore.pins.get(link.userId)?.failedAttempts).toBe(5);
  });

  it("counts consecutive failures only: a right PIN starts the count again", async () => {
    const d = await deps();
    const userId = uuidv7();
    const h = createHandlers(d);
    const first = await approveLink(d, { userId });
    for (let i = 0; i < 4; i += 1) {
      await expect(
        h.verifyPin({ token: first.token, pin: "590417", savedCardId: CARD }, meta()),
      ).rejects.toThrow();
    }
    await h.verifyPin({ token: first.token, pin: PIN, savedCardId: CARD }, meta());
    const second = await approveLink(d, { userId });
    await expect(
      h.verifyPin({ token: second.token, pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    expect(d.pinStore.outbox.at(-1)?.data).toEqual({ userId, attemptsLeft: 4 });
  });

  it("RESET_REQUIRED refuses before hashing", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId, { resetRequiredAt: new Date(NOW - HOUR) });
    const { token } = await approveLink(d, { userId });
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "PIN_RESET_REQUIRED",
    });
    expect(d.hasher.verifies).toBe(0);
    expect(d.pinStore.outbox).toHaveLength(0);
  });

  it.each([
    ["frozen", "ACCOUNT_FROZEN"],
    ["sim_change", "BLOCKED"],
    ["inactive_reset", "BLOCKED"],
  ] as const)("an active %s block refuses (%s) before hashing", async (kind, code) => {
    const d = await deps();
    const { token, link } = await approveLink(d);
    d.store.blocks.push(
      block({
        kind,
        subjectId: link.userId,
        until: kind === "sim_change" ? new Date(NOW + DAY) : undefined,
      }),
    );
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code,
    });
    expect(d.hasher.verifies).toBe(0);
    expect(d.store.links[0]?.usedAt).toBeUndefined();
  });

  it("a lifted freeze or an ended SIM-change block no longer refuses", async () => {
    const d = await deps();
    const { token, link } = await approveLink(d);
    d.store.blocks.push(
      block({ kind: "frozen", subjectId: link.userId, liftedAt: new Date(NOW - HOUR) }),
      block({
        kind: "sim_change",
        subjectId: link.userId,
        setAt: new Date(NOW - 4 * DAY),
        until: new Date(NOW - DAY),
      }),
    );
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({
      ok: true,
    });
  });

  it("the post-reset cap: under and at it pass, over it is PIN_RESET_HOLD, and it ends after 24 hours", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId);
    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - HOUR), until: new Date(NOW + 23 * HOUR) }),
    ); // prettier-ignore
    const h = createHandlers(d);
    const under = await approveLink(d, { userId, amountCents: 4250 });
    await h.verifyPin({ token: under.token, pin: PIN, savedCardId: CARD }, meta());
    const over = await approveLink(d, { userId, amountCents: 751 });
    await expect(
      h.verifyPin({ token: over.token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "PIN_RESET_HOLD",
    });
    const at = await approveLink(d, { userId, amountCents: 750 });
    await expect(
      h.verifyPin({ token: at.token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({ ok: true });
    // The refusal spent no hashing: two successes, two checks.
    expect(d.hasher.verifies).toBe(2);

    d.clock.advance(23 * HOUR);
    const after = await approveLink(d, { userId, amountCents: 9000 });
    await expect(
      h.verifyPin({ token: after.token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({
      ok: true,
    });
  });

  it("an approval that expired unredeemed gives its amount back to the cap", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId);
    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - HOUR), until: new Date(NOW + 23 * HOUR) }),
    ); // prettier-ignore
    const h = createHandlers(d);
    await h.verifyPin({ token: (await approveLink(d, { userId, amountCents: 5000 })).token, pin: PIN, savedCardId: CARD }, meta());
    d.clock.advance((APPROVAL_MINUTES + 1) * 60_000);
    const next = await approveLink(d, { userId, amountCents: 5000 });
    await expect(h.verifyPin({ token: next.token, pin: PIN, savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
  }); // prettier-ignore

  it("a voided approval gives its amount back to the cap", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId);
    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - HOUR), until: new Date(NOW + 23 * HOUR) }),
    ); // prettier-ignore
    const h = createHandlers(d);
    await h.verifyPin({ token: (await approveLink(d, { userId, amountCents: 5000 })).token, pin: PIN, savedCardId: CARD }, meta());
    for (const approval of d.pinStore.approvals) approval.voidedAt = new Date(NOW);
    const next = await approveLink(d, { userId, amountCents: 5000 });
    await expect(h.verifyPin({ token: next.token, pin: PIN, savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
  }); // prettier-ignore

  it("asks for the one-time code first where the first-spend rules say so", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId, {
      setAt: new Date(NOW - 200 * DAY),
      lastVerifiedAt: new Date(NOW - 91 * DAY),
    });
    const { token } = await approveLink(d, { userId, otp: false });
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "OTP_REQUIRED",
    });
    expect(d.hasher.verifies).toBe(0);
    // The same with the code done on the link passes.
    const done = await approveLink(d, { userId, otp: true });
    await expect(
      createHandlers(d).verifyPin({ token: done.token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({ ok: true });
  });

  it("re-hashes with the newest pepper after a right PIN with an older version", async () => {
    const d = await deps();
    const { fakeHasher } = await import("./pin-helpers");
    const hasher = fakeHasher(2);
    d.pinHasher = hasher;
    const { token, link } = await approveLink(d);
    await createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta());
    expect(d.pinStore.pins.get(link.userId)).toMatchObject({
      pepperVersion: 2,
      pinHash: `fake:v2:${PIN}`,
    });
    expect(hasher.hashes).toBe(1);
    // A wrong PIN never re-hashes.
    const again = await approveLink(d, { userId: link.userId });
    await expect(createHandlers(d).verifyPin({ token: again.token, pin: "590417", savedCardId: CARD }, meta())).rejects.toThrow();
    expect(hasher.hashes).toBe(1);
  }); // prettier-ignore

  it("refuses links that are unknown, of another purpose, used or expired, and Muse linking is not built", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const unknown = "A".repeat(43);
    await expect(h.verifyPin({ token: unknown, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "LINK_INVALID" });
    const setup = await addLink(d.store, { purpose: "setup" });
    await expect(h.verifyPin({ token: setup.token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "LINK_INVALID" });
    const used = await approveLink(d);
    lastLink(d).usedAt = new Date(NOW - 1000);
    await expect(h.verifyPin({ token: used.token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "LINK_USED" });
    const expired = await approveLink(d);
    lastLink(d).expiresAt = new Date(NOW);
    await expect(h.verifyPin({ token: expired.token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    const muse = await addLink(d.store, { purpose: "muse_link", otpVerifiedAt: new Date(NOW) });
    await expect(h.verifyPin({ token: muse.token, pin: PIN }, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.hasher.verifies).toBe(0);
  }); // prettier-ignore

  it("two submissions racing for one link: the second finds it used and writes nothing", async () => {
    const d = await deps();
    const { token, link } = await approveLink(d);
    const original = d.pinStore.transaction.bind(d.pinStore);
    d.pinStore.transaction = (work, access) => {
      // The other submission won between the link check and this transaction.
      const row = d.store.links.find((l) => l.id === link.id);
      if (row !== undefined) row.usedAt = new Date(NOW);
      return original(work, access);
    };
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "LINK_USED",
    });
    expect(d.pinStore.approvals).toHaveLength(0);
    expect(d.pinStore.outbox).toHaveLength(0);
    expect(d.pinStore.pins.get(link.userId)?.lastSpendAt).toBeUndefined();
  });

  it("without a pepper answers UNAVAILABLE before reading anything, logged at error", async () => {
    const d = await deps();
    d.pinHasher = undefined;
    const { token } = await approveLink(d);
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(d.store.lookups).toHaveLength(0);
    expect(d.logs.some((l) => l.includes('"level":"error"') && l.includes("no PIN pepper"))).toBe(
      true,
    );
  });

  it("refuses malformed input, and a database failure is UNAVAILABLE; no PIN, token or approval in any log", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { token } = await approveLink(d);
    for (const input of [{ token, pin: "48291" + "37", savedCardId: CARD }, { token, pin: PIN, savedCardId: CARD, extra: 1 }, { token, savedCardId: CARD }, { token, pin: PIN, savedCardId: "card_1" }]) {
      await expect(h.verifyPin(input, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    d.pinStore.failNext = true;
    await expect(h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta());
    const id = String(d.pinStore.outbox[0]?.data["approvalId"]);
    const logs = d.logs.join("\n");
    for (const secret of [PIN, token, id, `fake:v1:${PIN}`]) expect(logs).not.toContain(secret);
  }); // prettier-ignore
});

describe("setPin", () => {
  async function setupLink(d: TestDeps, otp = true) {
    return addLink(d.store, {
      purpose: "setup",
      refType: undefined,
      refId: undefined,
      amountCents: undefined,
      otpVerifiedAt: otp ? new Date(NOW - 60_000) : undefined,
      expiresAt: new Date(NOW + 30 * 60_000),
    });
  }

  it("on a setup link sets the first PIN once, with no cooldown, and writes pin.set", async () => {
    const d = await deps();
    const { token, link } = await setupLink(d);
    await expect(createHandlers(d).setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).resolves.toEqual(
      { ok: true },
    );
    expect(d.pinStore.pins.get(link.userId)).toMatchObject({
      pinHash: `fake:v1:${PIN}`,
      pepperVersion: 1,
      failedAttempts: 0,
    });
    expect(d.store.links[0]?.usedAt).toEqual(new Date(NOW));
    expect(d.store.blocks).toHaveLength(0);
    expect(d.pinStore.outbox.map((e) => [e.type, e.data])).toEqual([
      ["pin.set", { userId: link.userId }],
    ]);
    await expect(createHandlers(d).setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject(
      { code: "LINK_USED" },
    );
  }); // prettier-ignore

  it("refuses without the one-time code on the link, before hashing", async () => {
    const d = await deps();
    const noOtp = await setupLink(d, false);
    await expect(createHandlers(d).setPin({ token: noOtp.token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    const withExisting = await setupLink(d, false);
    withPin(d, withExisting.link.userId);
    await expect(createHandlers(d).setPin({ token: withExisting.token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(d.hasher.hashes + d.hasher.verifies).toBe(0);
  }); // prettier-ignore

  describe("when the person already has a PIN (setup resumed, D-147)", () => {
    const TICKET = { registrationTicket: "t".repeat(43), registrationExpiresAt: new Date(NOW + 5 * 60_000).toISOString() }; // prettier-ignore

    async function resumed(overrides: Parameters<typeof pinRow>[2] = {}) {
      const d = await deps();
      const tickets: string[] = [];
      // The ticket is asked for as a resumed one (D-147: email only, with wait, when a factor counts).
      d.registrationTickets = (_userId, linkId, resumed) => {
        if (resumed !== undefined) tickets.push(linkId);
        return Promise.resolve(TICKET);
      };
      const { token, link } = await setupLink(d);
      withPin(d, link.userId, overrides);
      return { d, token, link, tickets, h: createHandlers(d) };
    }

    it("the right PIN uses the link once and answers the ticket; nothing replaced, no pin.set", async () => {
      const { d, token, link, tickets, h } = await resumed({ failedAttempts: 2 });
      await expect(h.setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).resolves.toEqual({ ok: true, ...TICKET });
      expect(tickets).toEqual([link.id]);
      expect(d.store.links[0]?.usedAt).toEqual(new Date(NOW));
      expect(pinOf(d, link.userId)).toMatchObject({ pinHash: `fake:v1:${PIN}`, failedAttempts: 0 });
      expect(pinOf(d, link.userId).lastSpendAt).toBeUndefined();
      expect(d.hasher.hashes).toBe(0);
      expect(types(d)).toEqual([]);
      await expect(h.setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "LINK_USED" });
    }); // prettier-ignore

    it("a wrong PIN counts like verifyPin, keeps the link, and never overwrites the hash; 5 lock it", async () => {
      const { d, token, link, tickets, h } = await resumed();
      for (let i = 1; i < MAX_PIN_TRIES; i += 1) {
        await expect(h.setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).rejects.toMatchObject({ code: "PIN_INCORRECT" });
      }
      expect(d.store.links[0]?.usedAt).toBeUndefined();
      await expect(h.setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).rejects.toMatchObject({ code: "PIN_LOCKED" });
      expect(pinOf(d, link.userId)).toMatchObject({ pinHash: `fake:v1:${PIN}`, failedAttempts: 5, lockedAt: new Date(NOW) });
      expect(types(d)).toEqual(["pin.failed", "pin.failed", "pin.failed", "pin.failed", "security.block_set", "pin.locked"]);
      expect(d.store.blocks.map((b) => b.kind)).toEqual(["locked"]);
      // Locked: the right PIN is refused too, with no hashing at all.
      const verifies = d.hasher.verifies;
      await expect(h.setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "PIN_LOCKED" });
      expect(d.hasher.verifies).toBe(verifies);
      expect(d.hasher.hashes).toBe(0);
      expect(tickets).toEqual([]);
      expect(d.store.links[0]?.usedAt).toBeUndefined();
    }); // prettier-ignore

    it("a weak-looking existing PIN is not judged again; a typed mismatch is still PIN_MISMATCH", async () => {
      const { d, token, h } = await resumed({ pinHash: "fake:v1:1234" });
      await expect(h.setPin({ token, pin: "1234", pinConfirm: "1243" }, meta())).rejects.toMatchObject({ code: "PIN_MISMATCH" });
      await expect(h.setPin({ token, pin: "1234", pinConfirm: "1234" }, meta())).resolves.toMatchObject({ ok: true });
      expect(d.hasher.hashes).toBe(0);
    }); // prettier-ignore

    it("RESET_REQUIRED, Frozen, a SIM-change block and inactive_reset refuse before any hash, and the link stays", async () => {
      const r = await resumed({ resetRequiredAt: new Date(NOW - DAY) });
      await expect(r.h.setPin({ token: r.token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "PIN_RESET_REQUIRED" });
      const held = [];
      for (const kind of ["frozen", "sim_change", "inactive_reset"] as const) {
        const f = await resumed();
        f.d.store.blocks.push(block({ subjectId: f.link.userId, kind }));
        await expect(f.h.setPin({ token: f.token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
        held.push(f);
      }
      for (const { d } of [r, ...held]) {
        expect(d.hasher.verifies + d.hasher.hashes).toBe(0);
        expect(d.store.links[0]?.usedAt).toBeUndefined();
        expect(types(d)).toEqual([]);
      }
    }); // prettier-ignore

    it("re-hashes an old pepper after the right PIN", async () => {
      const { d, token, link } = await resumed();
      const { fakeHasher } = await import("./pin-helpers");
      d.pinHasher = fakeHasher(2);
      await createHandlers(d).setPin({ token, pin: PIN, pinConfirm: PIN }, meta());
      expect(pinOf(d, link.userId)).toMatchObject({ pepperVersion: 2, pinHash: `fake:v2:${PIN}` });
    }); // prettier-ignore
  });

  it("refuses a confirmation that differs, and weak PINs (sequence, same digit, the phone's last 4, the list)", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { token } = await setupLink(d);
    await expect(h.setPin({ token, pin: PIN, pinConfirm: "482914" }, meta())).rejects.toMatchObject({ code: "PIN_MISMATCH" });
    for (const pin of ["1234", "4321", "7777", "0173", "2580", "123456"]) {
      await expect(h.setPin({ token, pin, pinConfirm: pin }, meta())).rejects.toMatchObject({ code: "PIN_WEAK" });
    }
    expect(d.hasher.hashes).toBe(0);
    expect(d.store.links[0]?.usedAt).toBeUndefined();
  }); // prettier-ignore

  it("is UNAVAILABLE while the person's phone cannot be read (user-service, step 7)", async () => {
    const d = await deps();
    d.profiles = { get: () => Promise.resolve(undefined) };
    const { token } = await setupLink(d);
    await expect(createHandlers(d).setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
  }); // prettier-ignore

  it("refuses links of other purposes", async () => {
    const d = await deps();
    const { token } = await approveLink(d);
    await expect(createHandlers(d).setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "LINK_INVALID" });
  }); // prettier-ignore

  describe("on a pin_reset link", () => {
    async function resetLink(d: TestDeps, userId: string) {
      return addLink(d.store, {
        userId,
        purpose: "pin_reset",
        refType: undefined,
        refId: undefined,
        amountCents: undefined,
        expiresAt: new Date(NOW + 30 * 60_000),
      });
    }

    it("sets nothing while the second factor is not built (never on texts alone, D-076)", async () => {
      const d = await deps();
      const userId = uuidv7();
      withPin(d, userId, { lockedAt: new Date(NOW - HOUR), failedAttempts: 5 });
      const { token } = await resetLink(d, userId);
      await expect(createHandlers(d).setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(d.pinStore.pins.get(userId)?.lockedAt).toBeDefined();
      expect(d.hasher.hashes + d.hasher.verifies).toBe(0);
    }); // prettier-ignore

    it("refuses the old PIN again (PIN_REUSED) and keeps the link", async () => {
      const d = await deps({ resetChecks: passingReset() });
      const userId = uuidv7();
      withPin(d, userId, { resetRequiredAt: new Date(NOW - HOUR) });
      const { token } = await resetLink(d, userId);
      await expect(createHandlers(d).setPin({ token, pin: PIN, pinConfirm: PIN }, meta())).rejects.toMatchObject({ code: "PIN_REUSED" });
      expect(d.store.links[0]?.usedAt).toBeUndefined();
      expect(d.pinStore.pins.get(userId)?.resetRequiredAt).toBeDefined();
    }); // prettier-ignore

    it("replaces the PIN, clears LOCKED and RESET_REQUIRED, and starts the 24-hour cap", async () => {
      const d = await deps({ resetChecks: passingReset("unavailable") });
      const userId = uuidv7();
      withPin(d, userId, { lockedAt: new Date(NOW - HOUR), failedAttempts: 5, resetRequiredAt: new Date(NOW - HOUR) });
      d.store.blocks.push(block({ kind: "locked", subjectId: userId }));
      const { token } = await resetLink(d, userId);
      await expect(createHandlers(d).setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).resolves.toEqual({ ok: true });
      expect(d.pinStore.pins.get(userId)).toMatchObject({
        pinHash: "fake:v1:590417", failedAttempts: 0, lockedAt: undefined, resetRequiredAt: undefined, resetAt: new Date(NOW),
      });
      expect(d.store.blocks.find((b) => b.kind === "locked")?.liftedAt).toEqual(new Date(NOW));
      const cap = d.store.blocks.find((b) => b.kind === "post_reset_cap");
      expect(cap?.until).toEqual(new Date(NOW + DAY));
      expect(d.store.blocks.some((b) => b.kind === "sim_change")).toBe(false);
      expect(types(d)).toEqual(["security.block_lifted", "security.block_set", "pin.reset"]);
      expect(d.pinStore.outbox.at(-1)?.data).toEqual({ userId, spendHoldUntil: new Date(NOW + DAY).toISOString() });
    }); // prettier-ignore

    it("after it, the first spend needs the code and the cap holds", async () => {
      const d = await deps({ resetChecks: passingReset("clean") });
      const userId = uuidv7();
      withPin(d, userId, { lastSpendAt: new Date(NOW - DAY) });
      const { token } = await resetLink(d, userId);
      const h = createHandlers(d);
      await h.setPin({ token, pin: "590417", pinConfirm: "590417" }, meta());
      d.clock.advance(60_000);
      const noCode = await approveLink(d, { userId, otp: false });
      await expect(h.verifyPin({ token: noCode.token, pin: "590417", savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "OTP_REQUIRED" });
      const big = await approveLink(d, { userId, amountCents: 5001 });
      await expect(h.verifyPin({ token: big.token, pin: "590417", savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "PIN_RESET_HOLD" });
      const ok = await approveLink(d, { userId, amountCents: 5000 });
      await expect(h.verifyPin({ token: ok.token, pin: "590417", savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
    }); // prettier-ignore

    it("a reported SIM change blocks for 72 hours and the cap follows it; 90 days inactive adds the support check", async () => {
      const d = await deps({ resetChecks: passingReset("changed") });
      const userId = uuidv7();
      withPin(d, userId, { setAt: new Date(NOW - 400 * DAY), lastVerifiedAt: new Date(NOW - 100 * DAY) });
      const { token } = await resetLink(d, userId);
      await createHandlers(d).setPin({ token, pin: "590417", pinConfirm: "590417" }, meta());
      const byKind = new Map(d.store.blocks.map((b) => [b.kind, b]));
      expect(byKind.get("sim_change")?.until).toEqual(new Date(NOW + 72 * HOUR));
      expect(byKind.get("post_reset_cap")?.until).toEqual(new Date(NOW + 96 * HOUR));
      expect(byKind.get("inactive_reset")?.until).toBeUndefined();
      await expect(createHandlers(d).getSpendAllowance({ userId }, meta())).resolves.toMatchObject({
        walletApprovals: "blocked", blockKind: "inactive_reset",
      });
    }); // prettier-ignore
  });
});

describe("with the real argon2id hasher", () => {
  it("sets a PIN on a setup link, then approves with it and refuses another", async () => {
    const d = await deps();
    d.pinHasher = createPinHasher({
      current: 1,
      byVersion: new Map([[1, "made-up-pepper-for-the-pins-test-0123456789"]]),
    });
    const h = createHandlers(d);
    const setup = await addLink(d.store, { purpose: "setup", otpVerifiedAt: new Date(NOW) });
    await h.setPin({ token: setup.token, pin: PIN, pinConfirm: PIN }, meta());
    const stored = d.pinStore.pins.get(setup.link.userId);
    expect(hasPinParams(stored?.pinHash ?? "")).toBe(true);
    expect(stored?.pinHash).not.toContain(PIN);
    const wrong = await approveLink(d, { userId: setup.link.userId });
    await expect(
      h.verifyPin({ token: wrong.token, pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({
      code: "PIN_INCORRECT",
    });
    await expect(
      h.verifyPin({ token: wrong.token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({
      ok: true,
    });
  });
});

describe("redeemApproval", () => {
  async function approved(d: TestDeps) {
    const { token, link } = await approveLink(d);
    await createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta());
    const id = String(d.pinStore.outbox.at(-1)?.data["approvalId"]);
    const bound = {
      userId: link.userId,
      refType: "order",
      refId: link.refId,
      amountCents: 4250,
      savedCardId: CARD,
    };
    return { id, bound };
  }

  it("says yes once; a retry with the same key gets the same answer, another key does not", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { id, bound } = await approved(d);
    const input = { approvalId: id, bound, idempotencyKey: "hold:order-1" };
    await expect(h.redeemApproval(input, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemApproval(input, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemApproval({ ...input, idempotencyKey: "hold:order-2" }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    // A retry after expiry still gets its answer.
    d.clock.advance(APPROVAL_MINUTES * 60_000 + 1);
    await expect(h.redeemApproval(input, meta())).resolves.toEqual({ approved: true });
  }); // prettier-ignore

  it("refuses a wrong amount, ref, ref type or user, an expired or unknown approval, and works without a pepper", async () => {
    const d = await deps();
    d.pinHasher = undefined;
    const h = createHandlers(d);
    d.pinHasher = (await import("./pin-helpers")).fakeHasher();
    const { id, bound } = await approved(d);
    d.pinHasher = undefined;
    const key = "hold:order-9";
    for (const wrong of [
      { ...bound, amountCents: 4251 },
      { ...bound, refId: uuidv7() },
      { ...bound, refType: "booking" },
      { ...bound, userId: uuidv7() },
    ]) {
      await expect(h.redeemApproval({ approvalId: id, bound: wrong, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    }
    await expect(h.redeemApproval({ approvalId: "B".repeat(22), bound, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(h.redeemApproval({ approvalId: id, bound, idempotencyKey: "short" }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    d.clock.advance(APPROVAL_MINUTES * 60_000);
    await expect(h.redeemApproval({ approvalId: id, bound, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore

  // D-156 item 1 and the security pass: the card and the points travel with the approval, and the
  // wallet redeems it only with the very same card and points, both ways.
  it("D-156: verifyPin carries the card and the points, the approval holding the card amount; redeemApproval binds both exactly", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { token, link } = await approveLink(d);
    const savedCardId = uuidv7();
    await expect(h.verifyPin({ token, pin: PIN, savedCardId, pointsUsed: 2 }, meta())).resolves.toEqual({ ok: true });
    expect(d.pinStore.approvals[0]).toMatchObject({ amountCents: 4050, pointsUsed: 2, savedCardId });
    const data = d.pinStore.outbox.find((e) => e.type === "pin.verified")?.data ?? {};
    expect(data).toMatchObject({ amountCents: 4050, pointsUsed: 2, savedCardId });
    const id = String(data["approvalId"]);
    const bound = { userId: link.userId, refType: "order", refId: link.refId, amountCents: 4050 };
    const key = "hold:order-d156";
    for (const wrong of [
      bound,
      { ...bound, pointsUsed: 2 },
      { ...bound, savedCardId },
      { ...bound, pointsUsed: 1, savedCardId },
      { ...bound, pointsUsed: 2, savedCardId: uuidv7() },
      { ...bound, amountCents: 4250, pointsUsed: 2, savedCardId },
    ]) {
      await expect(h.redeemApproval({ approvalId: id, bound: wrong, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    }
    await expect(h.redeemApproval({ approvalId: id, bound: { ...bound, pointsUsed: 2, savedCardId }, idempotencyKey: key }, meta())).resolves.toEqual({ approved: true });
  }); // prettier-ignore

  // The final review's L3: the wallet finds the chosen card by string equality, so the event and
  // the approval carry the card id in the one form Postgres writes it (lower case).
  it("D-156: verifyPin writes the card id in lower case, whatever case the page sent", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { token, link } = await approveLink(d);
    const savedCardId = uuidv7();
    await expect(h.verifyPin({ token, pin: PIN, savedCardId: savedCardId.toUpperCase() }, meta())).resolves.toEqual({ ok: true });
    expect(d.pinStore.approvals[0]).toMatchObject({ savedCardId });
    const data = d.pinStore.outbox.find((e) => e.type === "pin.verified")?.data ?? {};
    expect(data["savedCardId"]).toBe(savedCardId);
    const bound = { userId: link.userId, refType: "order", refId: link.refId, amountCents: link.amountCents, savedCardId };
    await expect(h.redeemApproval({ approvalId: String(data["approvalId"]), bound, idempotencyKey: "hold:order-case" }, meta())).resolves.toEqual({ approved: true });
  }); // prettier-ignore

  it("D-156: an approval with no points is redeemed only with its card and no points (absent and 0 points are the same)", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { id, bound } = await approved(d);
    expect(d.pinStore.approvals[0]).toMatchObject({ pointsUsed: 0, savedCardId: CARD });
    const data = d.pinStore.outbox.find((e) => e.type === "pin.verified")?.data ?? {};
    expect(data).not.toHaveProperty("pointsUsed");
    expect(data["savedCardId"]).toBe(CARD);
    const key = "hold:order-plain";
    const { savedCardId: _card, ...noCard } = bound;
    for (const wrong of [{ ...bound, pointsUsed: 1 }, { ...bound, savedCardId: uuidv7() }, noCard]) {
      await expect(h.redeemApproval({ approvalId: id, bound: wrong, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    }
    await expect(h.redeemApproval({ approvalId: id, bound: { ...bound, pointsUsed: 0 }, idempotencyKey: key }, meta())).resolves.toEqual({ approved: true });
    await expect(h.redeemApproval({ approvalId: id, bound, idempotencyKey: key }, meta())).resolves.toEqual({ approved: true });
  }); // prettier-ignore

  // The owner's amendment of 2026-12-07 (item 5): the page shows the card and names it, so an
  // approval that names none is refused, never left to the wallet's default card. The contract's
  // field stays optional (the shape is unchanged); the refusal is behaviour, before the PIN is read.
  it("D-156: a pin_approve approval must name its card: without one it is VALIDATION_FAILED, before any hash, nothing counted, the link still usable", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { token, link } = await approveLink(d);
    for (const input of [{ token, pin: PIN }, { token, pin: "590417" }, { token, pin: PIN, pointsUsed: 2 }]) {
      await expect(h.verifyPin(input, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(d.hasher.verifies).toBe(0);
    expect(pinOf(d, link.userId)).toMatchObject({ failedAttempts: 0, lockedAt: undefined });
    expect(d.pinStore.approvals).toEqual([]);
    expect(d.pinStore.outbox).toEqual([]);
    expect(d.store.links.find((l) => l.id === link.id)?.usedAt).toBeUndefined();
    await expect(h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
    expect(d.pinStore.approvals[0]).toMatchObject({ savedCardId: CARD });
  }); // prettier-ignore

  // Its place in the order: the link's own refusals first (as before), then the card, then the
  // one-time code and every PIN state.
  it("D-156: the card check comes after the link's refusals and before the one-time code and the PIN state", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const used = await approveLink(d);
    lastLink(d).usedAt = new Date(NOW - 1000);
    await expect(h.verifyPin({ token: used.token, pin: PIN }, meta())).rejects.toMatchObject({ code: "LINK_USED" });
    const expired = await approveLink(d);
    lastLink(d).expiresAt = new Date(NOW);
    await expect(h.verifyPin({ token: expired.token, pin: PIN }, meta())).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    const userId = uuidv7();
    withPin(d, userId, { setAt: new Date(NOW - 200 * DAY), lastVerifiedAt: new Date(NOW - 91 * DAY) });
    const noCode = await approveLink(d, { userId, otp: false });
    await expect(h.verifyPin({ token: noCode.token, pin: PIN }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(h.verifyPin({ token: noCode.token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "OTP_REQUIRED" });
    // And before every PIN state: a locked account answers the same to a call that names no card.
    const locked = uuidv7();
    withPin(d, locked, { lockedAt: new Date(NOW - HOUR), failedAttempts: 5 });
    const onLocked = await approveLink(d, { userId: locked });
    await expect(h.verifyPin({ token: onLocked.token, pin: PIN }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(h.verifyPin({ token: onLocked.token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "PIN_LOCKED" });
    expect(d.hasher.verifies).toBe(0);
  }); // prettier-ignore

  // An approval given before 2026-12-07 could name no card: redeemApproval still binds it both
  // ways, so it is redeemed only without a card, never with one.
  it("D-156: an older approval that named no card is redeemed only without a card", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { id, bound } = await approved(d);
    const stored = d.pinStore.approvals[0];
    if (stored === undefined) throw new Error("no approval");
    stored.savedCardId = undefined;
    const { savedCardId: _card, ...noCard } = bound;
    const key = "hold:order-older";
    await expect(h.redeemApproval({ approvalId: id, bound, idempotencyKey: key }, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(h.redeemApproval({ approvalId: id, bound: noCard, idempotencyKey: key }, meta())).resolves.toEqual({ approved: true });
  }); // prettier-ignore

  it("D-156: points worth the whole amount are refused before any hash and the link stays usable; more than 3 are invalid", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const { token } = await approveLink(d, { amountCents: 300 });
    await expect(h.verifyPin({ token, pin: PIN, pointsUsed: 3, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(h.verifyPin({ token, pin: PIN, pointsUsed: 4, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(d.hasher.verifies).toBe(0);
    await expect(h.verifyPin({ token, pin: PIN, pointsUsed: 2, savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
    expect(d.pinStore.approvals[0]).toMatchObject({ amountCents: 100, pointsUsed: 2 });
  }); // prettier-ignore

  it("D-156: the post-reset cap counts the card amount, after the points", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = uuidv7();
    withPin(d, userId);
    d.store.blocks.push(block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - HOUR), until: new Date(NOW + 23 * HOUR) }));
    const capped = await approveLink(d, { userId, amountCents: 5_100 });
    await expect(h.verifyPin({ token: capped.token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "PIN_RESET_HOLD" });
    await expect(h.verifyPin({ token: capped.token, pin: PIN, pointsUsed: 1, savedCardId: CARD }, meta())).resolves.toEqual({ ok: true });
  }); // prettier-ignore

  it("D-156: a muse_link refuses the card and the points (VALIDATION_FAILED)", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId);
    const { token } = await addLink(d.store, { userId, purpose: "muse_link", refType: undefined, refId: undefined, amountCents: undefined, expiresAt: new Date(NOW + 10 * 60_000) });
    for (const extra of [{ pointsUsed: 1 }, { savedCardId: uuidv7() }, { pointsUsed: 0 }]) {
      await expect(createHandlers(d).verifyPin({ token, pin: PIN, ...extra }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  }); // prettier-ignore
});

describe("getSpendAllowance", () => {
  const output = authSecurityMethods.getSpendAllowance.output;

  it("allowed, capped with what is left and until when, blocked with the kind; NOT_FOUND with no PIN", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = uuidv7();
    await expect(h.getSpendAllowance({ userId }, meta())).rejects.toMatchObject({ code: "NOT_FOUND" });
    withPin(d, userId);
    await expect(h.getSpendAllowance({ userId }, meta())).resolves.toEqual({ walletApprovals: "allowed" });

    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - HOUR), until: new Date(NOW + 23 * HOUR) }),
    );
    await h.verifyPin({ token: (await approveLink(d, { userId, amountCents: 1200 })).token, pin: PIN, savedCardId: CARD }, meta());
    const capped = await h.getSpendAllowance({ userId }, meta());
    expect(capped).toEqual({
      walletApprovals: "capped", blockKind: "post_reset_cap", remainingCents: 3800, until: new Date(NOW + 23 * HOUR).toISOString(),
    });
    expect(output.safeParse(capped).success).toBe(true);

    d.store.blocks.push(block({ kind: "sim_change", subjectId: userId, until: new Date(NOW + 72 * HOUR) }));
    await expect(h.getSpendAllowance({ userId }, meta())).resolves.toEqual({
      walletApprovals: "blocked", blockKind: "sim_change", until: new Date(NOW + 72 * HOUR).toISOString(),
    });
    pinOf(d, userId).lockedAt = new Date(NOW);
    await expect(h.getSpendAllowance({ userId }, meta())).resolves.toEqual({ walletApprovals: "blocked", blockKind: "locked" });
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    await expect(h.getSpendAllowance({ userId }, meta())).resolves.toEqual({ walletApprovals: "blocked", blockKind: "frozen" });
    await expect(h.getSpendAllowance({ userId: "nope" }, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  }); // prettier-ignore

  it("the cap ends after its 24 hours; the first PIN is not a reset", async () => {
    const d = await deps();
    const userId = uuidv7();
    withPin(d, userId);
    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - HOUR), until: new Date(NOW + HOUR) }),
    ); // prettier-ignore
    d.clock.advance(HOUR);
    await expect(createHandlers(d).getSpendAllowance({ userId }, meta())).resolves.toEqual({
      walletApprovals: "allowed",
    });
  });
});

describe("the review fixes", () => {
  const setupOf = (d: TestDeps, otp = true) =>
    addLink(d.store, {
      purpose: "setup",
      refType: undefined,
      refId: undefined,
      amountCents: undefined,
      otpVerifiedAt: otp ? new Date(NOW - 60_000) : undefined,
      expiresAt: new Date(NOW + 30 * 60_000),
    });
  const resetOf = (d: TestDeps, userId: string) =>
    addLink(d.store, {
      userId,
      purpose: "pin_reset",
      refType: undefined,
      refId: undefined,
      amountCents: undefined,
      expiresAt: new Date(d.clock.now() + 30 * 60_000),
    });
  const approvedId = (d: TestDeps): string =>
    String(
      [...d.pinStore.outbox].reverse().find((e) => e.type === "pin.verified")?.data["approvalId"],
    );

  it("the cap counts from the earliest active cap: a second reset never refills it", async () => {
    const d = await deps({ resetChecks: passingReset("clean") });
    const userId = uuidv7();
    withPin(d, userId);
    const h = createHandlers(d);
    await h.setPin({ token: (await resetOf(d, userId)).token, pin: "590417", pinConfirm: "590417" }, meta());
    d.clock.advance(HOUR);
    const spend = await approveLink(d, { userId, amountCents: 5000 });
    await h.verifyPin({ token: spend.token, pin: "590417", savedCardId: CARD }, meta());
    // The wallet redeems it (an approval that expired unredeemed would give its amount back).
    await h.redeemApproval({ approvalId: approvedId(d), bound: { userId, refType: "order", refId: spend.link.refId, amountCents: 5000, savedCardId: CARD }, idempotencyKey: "hold:cap-1" }, meta());
    d.clock.advance(HOUR);
    await h.setPin({ token: (await resetOf(d, userId)).token, pin: "730164", pinConfirm: "730164" }, meta());
    await expect(h.getSpendAllowance({ userId }, meta())).resolves.toMatchObject({ walletApprovals: "capped", remainingCents: 0 });
    const one = await approveLink(d, { userId, amountCents: 1 });
    await expect(h.verifyPin({ token: one.token, pin: "730164", savedCardId: CARD }, meta())).rejects.toMatchObject({ code: "PIN_RESET_HOLD" });
    // Once the first cap ends, the second counts from its own start.
    d.clock.advance(22 * HOUR + 1);
    await expect(h.getSpendAllowance({ userId }, meta())).resolves.toMatchObject({ remainingCents: 5000 });
  }); // prettier-ignore

  it("a PIN reset is refused while Frozen, before any hashing, and keeps the link", async () => {
    const d = await deps({ resetChecks: passingReset() });
    const userId = uuidv7();
    withPin(d, userId, { lockedAt: new Date(NOW - HOUR), failedAttempts: 5 });
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    const { token } = await resetOf(d, userId);
    await expect(createHandlers(d).setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(d.hasher.hashes + d.hasher.verifies).toBe(0);
    expect(d.store.links.at(-1)?.usedAt).toBeUndefined();
    expect(d.pinStore.pins.get(userId)?.lockedAt).toBeDefined();
  }); // prettier-ignore

  it("redeemApproval says no when voided, or when the PIN is locked or reset-required or the account frozen at redeem time", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const userId = uuidv7();
    const cases: [string, () => void, () => void][] = [
      ["voided", () => { const a = d.pinStore.approvals.at(-1); if (a) a.voidedAt = new Date(NOW); }, () => undefined],
      ["locked", () => { pinOf(d, userId).lockedAt = new Date(NOW); }, () => { pinOf(d, userId).lockedAt = undefined; }],
      ["reset_required", () => { pinOf(d, userId).resetRequiredAt = new Date(NOW); }, () => { pinOf(d, userId).resetRequiredAt = undefined; }],
      ["frozen", () => { d.store.blocks.push(block({ kind: "frozen", subjectId: userId })); }, () => { d.store.blocks.length = 0; }],
    ];
    for (const [, spoil, restore] of cases) {
      const { token, link } = await approveLink(d, { userId });
      await h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta());
      const input = { approvalId: approvedId(d), bound: { userId, refType: "order", refId: link.refId, amountCents: 4250, savedCardId: CARD }, idempotencyKey: `hold:${link.id}` };
      spoil();
      await expect(h.redeemApproval(input, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      restore();
    }
    // A retry of a redemption already made is refused too while the account is frozen.
    const { token, link } = await approveLink(d, { userId });
    await h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta());
    const input = { approvalId: approvedId(d), bound: { userId, refType: "order", refId: link.refId, amountCents: 4250, savedCardId: CARD }, idempotencyKey: "hold:retry-1" };
    await h.redeemApproval(input, meta());
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    await expect(h.redeemApproval(input, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore

  it("on a pin_reset link the factor comes first: no PIN rule, user-service call or hash before it", async () => {
    const d = await deps();
    let profileCalls = 0;
    d.profiles = { get: () => { profileCalls += 1; return Promise.resolve(undefined); } };
    const userId = uuidv7();
    withPin(d, userId);
    const { token } = await resetOf(d, userId);
    for (const [pin, pinConfirm] of [["590417", "590418"], ["1234", "1234"], [PIN, PIN]]) {
      await expect(createHandlers(d).setPin({ token, pin, pinConfirm }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(profileCalls).toBe(0);
    expect(d.hasher.hashes + d.hasher.verifies).toBe(0);
  }); // prettier-ignore

  it("on a setup link the code comes first, and the link is used before hashing: a second post costs no hash", async () => {
    const d = await deps();
    const h = createHandlers(d);
    const noCode = await setupOf(d, false);
    await expect(h.setPin({ token: noCode.token, pin: "590417", pinConfirm: "590418" }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { token } = await setupOf(d);
    const first = h.setPin({ token, pin: "590417", pinConfirm: "590417" }, meta());
    const second = h.setPin({ token, pin: "590417", pinConfirm: "590417" }, meta());
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "LINK_USED" } });
    expect(d.hasher.hashes).toBe(1);
  }); // prettier-ignore

  it("event idempotency keys never repeat, even when the try count does", async () => {
    const d = await deps();
    const userId = uuidv7();
    const h = createHandlers(d);
    const first = await approveLink(d, { userId });
    await expect(
      h.verifyPin({ token: first.token, pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toThrow();
    await h.verifyPin({ token: first.token, pin: PIN, savedCardId: CARD }, meta());
    const second = await approveLink(d, { userId });
    await expect(
      h.verifyPin({ token: second.token, pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toThrow();
    const keys = d.pinStore.outbox.map((e) => e.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("a recent reset counts as activity: no inactive_reset after it", async () => {
    const d = await deps({ resetChecks: passingReset() });
    const userId = uuidv7();
    withPin(d, userId, { setAt: new Date(NOW - 400 * DAY), lastVerifiedAt: new Date(NOW - 300 * DAY), resetAt: new Date(NOW - 10 * DAY) });
    await createHandlers(d).setPin({ token: (await resetOf(d, userId)).token, pin: "590417", pinConfirm: "590417" }, meta());
    expect(d.store.blocks.some((b) => b.kind === "inactive_reset")).toBe(false);
  }); // prettier-ignore

  it("a customer with no phone on file is refused (FORBIDDEN, D-085 item 4); an unreadable profile is UNAVAILABLE", async () => {
    const d = await deps();
    d.profiles = { get: () => Promise.resolve({ locale: "en", firstName: undefined }) };
    const { token } = await setupOf(d);
    await expect(createHandlers(d).setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    d.profiles = { get: () => Promise.resolve(undefined) };
    await expect(createHandlers(d).setPin({ token, pin: "590417", pinConfirm: "590417" }, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.hasher.hashes).toBe(0);
    expect(d.store.links.at(-1)?.usedAt).toBeUndefined();
  }); // prettier-ignore

  it("a reset voids approvals made with the old PIN: approve, RESET_REQUIRED, reset, redeem → no", async () => {
    const d = await deps({ resetChecks: passingReset() });
    const userId = uuidv7();
    withPin(d, userId);
    const h = createHandlers(d);
    const { token, link } = await approveLink(d, { userId });
    await h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta());
    const input = { approvalId: approvedId(d), bound: { userId, refType: "order", refId: link.refId, amountCents: 4250, savedCardId: CARD }, idempotencyKey: "hold:after-reset" };
    pinOf(d, userId).resetRequiredAt = new Date(NOW);
    await h.setPin({ token: (await resetOf(d, userId)).token, pin: "590417", pinConfirm: "590417" }, meta());
    expect(pinOf(d, userId).resetRequiredAt).toBeUndefined();
    expect(d.pinStore.approvals.at(-1)?.voidedAt).toEqual(new Date(NOW));
    await expect(h.redeemApproval(input, meta())).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  }); // prettier-ignore
});
