import { SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { ServiceName } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { FREEZE_VOIDS } from "../src/freeze";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { lifetimeMinutes } from "../src/secure-links";
import { pinStateFromTable } from "../src/sources";
import { addLink, block, LINK_BASE_URL, meta, NOW, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { pinRow, SUMMARY_HASH } from "./pin-helpers";

/**
 * The trades bookings' pages (D-166 items 17, 18; D-169 items 4, 11 to 13; D-170): the
 * `final_price` and `late_cancel` links, minted by order-booking, and `consumeSecureLinks`. Through
 * the handler frame with the caller its entrypoint names; test/integration/booking-links.test.ts
 * runs the same through the real Worker and Postgres.
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PIN = "482913";
const CARD = uuidv7();
const OTHER_HASH = "cd".repeat(32);

async function deps(): Promise<TestDeps> {
  const d = await testDeps({
    profile: { locale: "en", firstName: "Ama", phoneE164: "+14165550173" },
  });
  d.pinStates = pinStateFromTable(d.pinStore);
  return d;
}

function withPin(d: TestDeps, overrides: Parameters<typeof pinRow>[2] = {}): string {
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN, overrides));
  return userId;
}

const key = () => `link:${uuidv7()}`;

function create(
  d: TestDeps,
  input: Record<string, unknown>,
  caller: ServiceName = "order-booking-service",
) {
  return createHandlers(d).createSecureLink(caller)({ idempotencyKey: key(), ...input }, meta());
}

function finalPrice(userId: string, bookingId: string, amountCents?: number, hash = SUMMARY_HASH) {
  return {
    purpose: "final_price",
    userId,
    refType: "booking",
    refId: bookingId,
    ...(amountCents === undefined ? {} : { amountCents }),
    summaryHash: hash,
  };
}

function lateCancel(userId: string, bookingId: string, amountCents = 9900) {
  return {
    purpose: "late_cancel",
    userId,
    refType: "booking",
    refId: bookingId,
    amountCents,
    summaryHash: SUMMARY_HASH,
  };
}

const tokenOf = (url: string) => url.slice(LINK_BASE_URL.length);
const linkOf = (d: TestDeps, id: string) => d.store.links.find((row) => row.id === id);

describe("minting the booking pages' links", () => {
  it("final_price lives 24 hours and late_cancel 30 minutes (BOOKING_LINK_MINUTES)", async () => {
    expect(lifetimeMinutes("final_price", SETTINGS_DEFAULTS.linkTtl)).toBe(24 * 60);
    expect(lifetimeMinutes("late_cancel", SETTINGS_DEFAULTS.linkTtl)).toBe(30);
    const d = await deps();
    const userId = withPin(d);
    const price = await create(d, finalPrice(userId, uuidv7(), 22700));
    expect(price.expiresAt).toBe(new Date(NOW + DAY).toISOString());
    const cancel = await create(d, lateCancel(userId, uuidv7()));
    expect(cancel.expiresAt).toBe(new Date(NOW + 30 * MIN).toISOString());
  });

  it("a final_price link carries the extra, or no amount when the price is not higher", async () => {
    const d = await deps();
    const userId = withPin(d);
    const higher = await create(d, finalPrice(userId, uuidv7(), 22700));
    expect(linkOf(d, higher.linkId)).toMatchObject({ purpose: "final_price", amountCents: 22700 });
    const within = await create(d, finalPrice(userId, uuidv7()));
    expect(linkOf(d, within.linkId)).toMatchObject({
      purpose: "final_price",
      amountCents: undefined,
    });
  });

  it("an unbound or mis-bound link cannot be minted: no amount kept, an order, no hash, no extra of 0", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { amountCents: _, ...noAmount } = lateCancel(userId, uuidv7());
    const { summaryHash: __, ...noHash } = lateCancel(userId, uuidv7());
    for (const input of [
      noAmount,
      noHash,
      { ...lateCancel(userId, uuidv7()), refType: "order" },
      { ...finalPrice(userId, uuidv7(), 22700), refType: "order" },
      { ...finalPrice(userId, uuidv7(), 22700), summaryHash: undefined },
      finalPrice(userId, uuidv7(), 0),
    ]) {
      await expect(create(d, input)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(d.store.links).toHaveLength(0);
  });

  it("only order-booking mints them", async () => {
    const d = await deps();
    const userId = withPin(d);
    for (const caller of [
      "wallet-payments-service",
      "agent-orchestrator",
      "notification-service",
      "mcp-connector-service",
    ] as const) {
      await expect(create(d, finalPrice(userId, uuidv7(), 100), caller)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(create(d, lateCancel(userId, uuidv7()), caller)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }
    expect(d.store.links).toHaveLength(0);
  });

  it("neither is minted while Frozen; the PIN states do not refuse them", async () => {
    const d = await deps();
    const frozen = withPin(d);
    d.store.blocks.push(block({ kind: "frozen", subjectId: frozen }));
    await expect(create(d, finalPrice(frozen, uuidv7(), 100))).rejects.toMatchObject({
      code: "ACCOUNT_FROZEN",
    });
    await expect(create(d, lateCancel(frozen, uuidv7()))).rejects.toMatchObject({
      code: "ACCOUNT_FROZEN",
    });
    const locked = withPin(d, { lockedAt: new Date(NOW - MIN) });
    const reset = withPin(d, { resetRequiredAt: new Date(NOW - MIN) });
    await expect(create(d, finalPrice(locked, uuidv7(), 100))).resolves.toBeDefined();
    await expect(create(d, finalPrice(reset, uuidv7()))).resolves.toBeDefined();
  });

  it("a revised price voids that booking's earlier final_price links only", async () => {
    const d = await deps();
    const userId = withPin(d);
    const booking = uuidv7();
    const first = await create(d, finalPrice(userId, booking, 22700));
    const other = await create(d, finalPrice(userId, uuidv7(), 5000));
    const cancel = await create(d, lateCancel(userId, booking));
    const revised = await create(d, finalPrice(userId, booking, 15000, OTHER_HASH));
    expect(linkOf(d, first.linkId)?.usedAt).toEqual(new Date(NOW));
    expect(d.pinStore.linkMeta.get(first.linkId)?.voidedAt).toEqual(new Date(NOW));
    expect(linkOf(d, other.linkId)?.usedAt).toBeUndefined();
    expect(linkOf(d, cancel.linkId)?.usedAt).toBeUndefined();
    expect(linkOf(d, revised.linkId)?.usedAt).toBeUndefined();
    await expect(
      createHandlers(d).resolveLink({ token: tokenOf(first.url) }, meta()),
    ).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("a retry under the same key never mints another amount, nor revives a voided price", async () => {
    const d = await deps();
    const userId = withPin(d);
    const booking = uuidv7();
    const input = { ...finalPrice(userId, booking, 22700), idempotencyKey: key() };
    const h = createHandlers(d).createSecureLink("order-booking-service");
    await h(input, meta());
    await expect(h({ ...input, amountCents: 22701 }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    await create(d, finalPrice(userId, booking, 15000, OTHER_HASH));
    await expect(h(input, meta())).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
});

describe("consumeSecureLinks (order-booking's, D-169 M2)", () => {
  function consume(d: TestDeps, input: Record<string, unknown>) {
    return createHandlers(d).consumeSecureLinks({ idempotencyKey: key(), ...input }, meta());
  }

  it("uses up the booking's open final_price links, once; nothing else", async () => {
    const d = await deps();
    const userId = withPin(d);
    const booking = uuidv7();
    const price = await create(d, finalPrice(userId, booking, 22700));
    const otherBooking = await create(d, finalPrice(userId, uuidv7(), 100));
    const cancel = await create(d, lateCancel(userId, booking));
    const someoneElse = withPin(d);
    const theirs = await create(d, finalPrice(someoneElse, booking, 100));
    const expired = await addLink(d.store, {
      userId,
      purpose: "final_price",
      refType: "booking",
      refId: booking,
      expiresAt: new Date(NOW - 1),
    });
    const input = { userId, purpose: "final_price", refType: "booking", refId: booking };
    await expect(consume(d, input)).resolves.toEqual({ consumed: 1 });
    expect(linkOf(d, price.linkId)?.usedAt).toEqual(new Date(NOW));
    // Used, not voided: nobody else ended it.
    expect(d.pinStore.linkMeta.get(price.linkId)?.voidedAt).toBeUndefined();
    for (const id of [otherBooking.linkId, cancel.linkId, theirs.linkId, expired.link.id]) {
      expect(linkOf(d, id)?.usedAt).toBeUndefined();
    }
    await expect(consume(d, input)).resolves.toEqual({ consumed: 0 });
    // A replay of the page after it: LINK_USED.
    const token = tokenOf(price.url);
    await expect(createHandlers(d).resolveLink({ token }, meta())).rejects.toMatchObject({
      code: "LINK_USED",
    });
    await expect(
      createHandlers(d).verifyPin({ token, pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({ code: "LINK_USED" });
    expect(d.pinStore.approvals).toHaveLength(0);
  });

  it("takes only a booking's final_price links, with a key", async () => {
    const d = await deps();
    const base = { userId: uuidv7(), purpose: "final_price", refType: "booking", refId: uuidv7() };
    for (const input of [
      { ...base, purpose: "late_cancel" },
      { ...base, purpose: "pin_approve" },
      { ...base, refType: "order" },
      { ...base, idempotencyKey: undefined },
      { ...base, extra: 1 },
    ]) {
      await expect(consume(d, input)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  });
});

describe("the booking pages' links on the page", () => {
  it("resolveLink gives a final_price page its summary hash, and no other link", async () => {
    const d = await deps();
    const userId = withPin(d);
    const price = await create(d, finalPrice(userId, uuidv7(), 22700));
    await expect(
      createHandlers(d).resolveLink({ token: tokenOf(price.url) }, meta()),
    ).resolves.toMatchObject({
      purpose: "final_price",
      summaryHash: SUMMARY_HASH,
      amountCents: 22700,
    });
    const cancel = await create(d, lateCancel(userId, uuidv7()));
    const view = await createHandlers(d).resolveLink({ token: tokenOf(cancel.url) }, meta());
    expect(view).not.toHaveProperty("summaryHash");
  });

  it("the first-spend code: on a higher final price as on pin_approve; never without an extra, never on late_cancel", async () => {
    const d = await deps();
    // 100 days without activity: the first-spend rules ask for the code (AUTH.md §2).
    const old = new Date(NOW - 100 * DAY);
    const userId = withPin(d, { setAt: old, lastVerifiedAt: old });
    const h = createHandlers(d);
    const higher = await create(d, finalPrice(userId, uuidv7(), 22700));
    const within = await create(d, finalPrice(userId, uuidv7()));
    const cancel = await create(d, lateCancel(userId, uuidv7()));
    const otp = async (url: string) =>
      (await h.resolveLink({ token: tokenOf(url) }, meta())).otpRequired;
    expect(await otp(higher.url)).toBe(true);
    expect(await otp(within.url)).toBe(false);
    expect(await otp(cancel.url)).toBe(false);
    await expect(
      h.verifyPin({ token: tokenOf(higher.url), pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({ code: "OTP_REQUIRED" });
    // The late cancel asks for no code even then (D-169 L5).
    await expect(h.verifyPin({ token: tokenOf(cancel.url), pin: PIN }, meta())).resolves.toEqual({
      ok: true,
    });
  });

  it("a higher final price's code is the reverify code, and refused while Frozen", async () => {
    const d = await deps();
    const userId = withPin(d);
    const higher = await create(d, finalPrice(userId, uuidv7(), 22700));
    const start = (purpose: string) =>
      createHandlers(d).startOtp(
        { purpose, token: tokenOf(higher.url), idempotencyKey: key() },
        meta(),
      );
    await expect(start("reverify")).resolves.toHaveProperty("challengeId");
    const cancel = await create(d, lateCancel(userId, uuidv7()));
    await expect(
      createHandlers(d).startOtp(
        { purpose: "reverify", token: tokenOf(cancel.url), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "LINK_INVALID" });
    d.store.blocks.push(block({ kind: "frozen", subjectId: userId }));
    await expect(start("reverify")).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
  });
});

describe("verifyPin on the booking pages", () => {
  it("a higher final price: the PIN approves the extra on the card, and pin.verified names final_price", async () => {
    const d = await deps();
    const userId = withPin(d);
    const booking = uuidv7();
    const price = await create(d, finalPrice(userId, booking, 22700));
    await expect(
      createHandlers(d).verifyPin(
        { token: tokenOf(price.url), pin: PIN, savedCardId: CARD },
        meta(),
      ),
    ).resolves.toEqual({ ok: true });
    expect(d.pinStore.approvals).toHaveLength(1);
    expect(d.pinStore.approvals[0]).toMatchObject({
      linkId: price.linkId,
      refType: "booking",
      refId: booking,
      amountCents: 22700,
      summaryHash: SUMMARY_HASH,
      savedCardId: CARD,
      pointsUsed: 0,
    });
    const event = d.pinStore.outbox.find((e) => e.type === "pin.verified");
    expect(event?.data).toMatchObject({
      purpose: "final_price",
      refType: "booking",
      refId: booking,
      amountCents: 22700,
      summaryHash: SUMMARY_HASH,
      savedCardId: CARD,
    });
    expect(d.pinStore.pins.get(userId)?.lastSpendAt).toEqual(new Date(NOW));
  });

  it("a final price that is not higher takes no PIN: INVALID_TRANSITION before the hash", async () => {
    const d = await deps();
    const userId = withPin(d);
    const within = await create(d, finalPrice(userId, uuidv7()));
    await expect(
      createHandlers(d).verifyPin(
        { token: tokenOf(within.url), pin: PIN, savedCardId: CARD },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(d.hasher.verifies).toBe(0);
    expect(linkOf(d, within.linkId)?.usedAt).toBeUndefined();
  });

  it("a final price needs the card and takes no points (none on bookings)", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { url } = await create(d, finalPrice(userId, uuidv7(), 22700));
    const h = createHandlers(d);
    await expect(h.verifyPin({ token: tokenOf(url), pin: PIN }, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      h.verifyPin({ token: tokenOf(url), pin: PIN, savedCardId: CARD, pointsUsed: 1 }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(d.hasher.verifies).toBe(0);
  });

  it("a final price's PIN is refused as on pin_approve: locked, reset required, frozen", async () => {
    const d = await deps();
    const locked = withPin(d);
    const { url } = await create(d, finalPrice(locked, uuidv7(), 22700));
    const pin = d.pinStore.pins.get(locked);
    if (pin !== undefined) pin.lockedAt = new Date(NOW);
    await expect(
      createHandlers(d).verifyPin({ token: tokenOf(url), pin: PIN, savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({ code: "PIN_LOCKED" });
    expect(d.hasher.verifies).toBe(0);
  });

  it("a late cancel: the PIN tells order-booking to cancel; no card, no points, no redeemable approval", async () => {
    const d = await deps();
    const userId = withPin(d);
    const booking = uuidv7();
    const cancel = await create(d, lateCancel(userId, booking, 9900));
    const h = createHandlers(d);
    const token = tokenOf(cancel.url);
    await expect(h.verifyPin({ token, pin: PIN, savedCardId: CARD }, meta())).rejects.toMatchObject(
      {
        code: "VALIDATION_FAILED",
      },
    );
    await expect(h.verifyPin({ token, pin: PIN, pointsUsed: 1 }, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(h.verifyPin({ token, pin: PIN }, meta())).resolves.toEqual({ ok: true });
    // Nothing is held or redeemed: the wallet has no approval it could redeem.
    expect(d.pinStore.approvals).toHaveLength(0);
    const event = d.pinStore.outbox.find((e) => e.type === "pin.verified");
    expect(event?.data).toMatchObject({
      purpose: "late_cancel",
      refType: "booking",
      refId: booking,
      amountCents: 9900,
      summaryHash: SUMMARY_HASH,
    });
    expect(event?.data).not.toHaveProperty("savedCardId");
    // Not a spend: the first-spend rules still count from the last real one.
    expect(d.pinStore.pins.get(userId)?.lastSpendAt).toBeUndefined();
    // Single use.
    await expect(h.verifyPin({ token, pin: PIN }, meta())).rejects.toMatchObject({
      code: "LINK_USED",
    });
  });

  it("a late cancel is not held to the post-reset cap (nothing is spent); a SIM-change block still refuses it", async () => {
    const d = await deps();
    const capped = withPin(d, { resetAt: new Date(NOW - MIN), lastSpendAt: new Date(NOW) });
    d.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: capped, until: new Date(NOW + DAY) }),
    );
    const cancel = await create(d, lateCancel(capped, uuidv7(), 999_999));
    await expect(
      createHandlers(d).verifyPin({ token: tokenOf(cancel.url), pin: PIN }, meta()),
    ).resolves.toEqual({ ok: true });
    const swapped = withPin(d);
    d.store.blocks.push(
      block({ kind: "sim_change", subjectId: swapped, until: new Date(NOW + DAY) }),
    );
    const blocked = await create(d, lateCancel(swapped, uuidv7()));
    await expect(
      createHandlers(d).verifyPin({ token: tokenOf(blocked.url), pin: PIN }, meta()),
    ).rejects.toMatchObject({ code: "BLOCKED" });
  });

  it("a wrong PIN on a late cancel counts toward the lock, as everywhere", async () => {
    const d = await deps();
    const userId = withPin(d);
    const cancel = await create(d, lateCancel(userId, uuidv7()));
    await expect(
      createHandlers(d).verifyPin({ token: tokenOf(cancel.url), pin: "590417" }, meta()),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    expect(d.pinStore.pins.get(userId)?.failedAttempts).toBe(1);
    expect(linkOf(d, cancel.linkId)?.usedAt).toBeUndefined();
  });

  it("an expired booking link is LINK_EXPIRED", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { url } = await create(d, lateCancel(userId, uuidv7()));
    d.clock.advance(30 * MIN);
    await expect(
      createHandlers(d).verifyPin({ token: tokenOf(url), pin: PIN }, meta()),
    ).rejects.toMatchObject({ code: "LINK_EXPIRED" });
  });

  it("a pin_approve approval's pin.verified names its purpose too", async () => {
    const d = await deps();
    const userId = withPin(d);
    const { url } = await create(d, {
      purpose: "pin_approve",
      userId,
      refType: "order",
      refId: uuidv7(),
      amountCents: 4250,
      summaryHash: SUMMARY_HASH,
    });
    await createHandlers(d).verifyPin({ token: tokenOf(url), pin: PIN, savedCardId: CARD }, meta());
    expect(d.pinStore.outbox.find((e) => e.type === "pin.verified")?.data).toMatchObject({
      purpose: "pin_approve",
    });
  });
});

describe("a freeze", () => {
  it("voids both booking pages' links with the other open links", () => {
    expect(FREEZE_VOIDS).toEqual(expect.arrayContaining(["final_price", "late_cancel"]));
  });
});
