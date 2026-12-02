import { authSecurityMethods, userServiceMethods } from "@heydovo/contracts";
import { createFake } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { INACTIVE_DAYS, resolveLink, sha256Hex } from "../src/links";
import type { PinState } from "../src/sources";
import { userProfilesFrom } from "../src/user-service";
import { addLink, block, newLinkToken, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";

const cid = "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
const DAY = 24 * 60 * 60_000;
const resolve = (deps: TestDeps, input: unknown) => resolveLink(deps, input, cid);

const healthyPin: PinState = {
  state: "ok",
  lastSpendAt: new Date(NOW - 2 * DAY),
  lastActivityAt: new Date(NOW - DAY),
  exposureOtpPending: false,
};

describe("resolveLink: the link itself", () => {
  it("returns the contract's output for a live link", async () => {
    const deps = await testDeps();
    const { token, link } = await addLink(deps.store);
    const out = await resolve(deps, { token });
    expect(out).toEqual({
      purpose: "pin_approve",
      locale: "en",
      amountCents: 4250,
      expiresAt: link.expiresAt.toISOString(),
      pinState: "not_set",
      linkId: link.id,
      otpRequired: true,
      userId: link.userId,
      refType: "order",
      refId: link.refId,
    });
    expect(authSecurityMethods.resolveLink.output.safeParse(out).success).toBe(true);
  });

  it("looks the link up by the SHA-256 of the token only, never the token itself", async () => {
    const deps = await testDeps();
    const { token } = await addLink(deps.store);
    await resolve(deps, { token });
    expect(deps.store.lookups).toEqual([await sha256HexOf(token)]);
    expect(deps.store.lookups[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.store.lookups.join()).not.toContain(token);
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("never returns the token or its hash", async () => {
    const deps = await testDeps();
    const { token } = await addLink(deps.store, { purpose: "track", usedAt: new Date(NOW - DAY) });
    const out = JSON.stringify(await resolve(deps, { token }));
    expect(out).not.toContain(token);
    expect(out).not.toContain(await sha256HexOf(token));
  });

  it("refuses an unknown token, a tampered one and a malformed one as LINK_INVALID", async () => {
    const deps = await testDeps();
    const { token } = await addLink(deps.store);
    const tampered = (token.startsWith("A") ? "B" : "A") + token.slice(1);
    for (const input of [
      { token: newLinkToken() },
      { token: tampered },
      { token: token.slice(1) },
      { token: `${token}x` },
      { token: token.replace(/./, "+") },
      { token, extra: true },
      {},
      null,
      token,
    ]) {
      await expect(resolve(deps, input)).rejects.toMatchObject({
        code: "LINK_INVALID",
        status: 404,
      });
    }
  });

  it("refuses a purpose the route does not serve as LINK_INVALID", async () => {
    const deps = await testDeps();
    for (const purpose of ["vendor_action", "admin", ""]) {
      const { token } = await addLink(deps.store, { purpose });
      await expect(resolve(deps, { token })).rejects.toMatchObject({ code: "LINK_INVALID" });
    }
  });

  it("refuses an expired link, at its expiry exactly too", async () => {
    const deps = await testDeps();
    const past = await addLink(deps.store, { expiresAt: new Date(NOW - 1) });
    await expect(resolve(deps, { token: past.token })).rejects.toMatchObject({
      code: "LINK_EXPIRED",
      status: 410,
    });
    const now = await addLink(deps.store, { expiresAt: new Date(NOW) });
    await expect(resolve(deps, { token: now.token })).rejects.toMatchObject({
      code: "LINK_EXPIRED",
    });
  });

  it("refuses a used link (replay), used and expired too; only `track` is reusable", async () => {
    const deps = await testDeps();
    for (const purpose of ["pin_approve", "setup", "privacy", "not_me", "unfreeze", "topup"]) {
      const { token } = await addLink(deps.store, { purpose, usedAt: new Date(NOW - 1000) });
      await expect(resolve(deps, { token })).rejects.toMatchObject({
        code: "LINK_USED",
        status: 410,
      });
    }
    const usedAndExpired = await addLink(deps.store, {
      usedAt: new Date(NOW - DAY),
      expiresAt: new Date(NOW - 1000),
    });
    await expect(resolve(deps, { token: usedAndExpired.token })).rejects.toMatchObject({
      code: "LINK_USED",
    });
    const track = await addLink(deps.store, {
      purpose: "track",
      refType: "order",
      amountCents: undefined,
      usedAt: new Date(NOW - 1000),
      expiresAt: new Date(NOW + 7 * DAY),
    });
    await expect(resolve(deps, { token: track.token })).resolves.toMatchObject({
      purpose: "track",
    });
  });

  it("passes otpVerifiedAt on from the link", async () => {
    const deps = await testDeps();
    const verifiedAt = new Date(NOW - 60_000);
    const { token } = await addLink(deps.store, {
      purpose: "privacy",
      refType: undefined,
      refId: undefined,
      amountCents: undefined,
      otpVerifiedAt: verifiedAt,
    });
    const out = await resolve(deps, { token });
    expect(out).toMatchObject({ otpRequired: true, otpVerifiedAt: verifiedAt.toISOString() });
    expect(out).not.toHaveProperty("refType");
    expect(out).not.toHaveProperty("amountCents");
  });
});

describe("resolveLink: otpRequired (AUTH.md §2, ALGORITHMS §7)", () => {
  const otpOf = async (deps: TestDeps, overrides: Parameters<typeof addLink>[1] = {}) =>
    (await resolve(deps, { token: (await addLink(deps.store, overrides)).token })).otpRequired;

  it("always for setup links (AUTH.md §2: the phone is verified by OTP)", async () => {
    const deps = await testDeps({ pin: healthyPin });
    for (const otpRequired of [false, true]) {
      expect(
        await otpOf(deps, {
          purpose: "setup",
          refType: undefined,
          refId: undefined,
          amountCents: undefined,
          otpRequired,
        }),
      ).toBe(true);
    }
  });

  it("always for muse_link links (AUTH.md §5: OTP, then the PIN)", async () => {
    const deps = await testDeps({ pin: healthyPin });
    expect(await otpOf(deps, { purpose: "muse_link", otpRequired: false })).toBe(true);
  });

  it("always for privacy and unfreeze links", async () => {
    const deps = await testDeps({ pin: healthyPin });
    expect(await otpOf(deps, { purpose: "privacy", refType: undefined, refId: undefined })).toBe(
      true,
    );
    expect(await otpOf(deps, { purpose: "unfreeze", refType: undefined, refId: undefined })).toBe(
      true,
    );
  });

  it("when the link was created to need one", async () => {
    const deps = await testDeps({ pin: healthyPin });
    expect(await otpOf(deps, { purpose: "pin_reset", otpRequired: true })).toBe(true);
    expect(await otpOf(deps, { purpose: "pin_reset", otpRequired: false })).toBe(false);
  });

  it("not on other purposes by themselves", async () => {
    const deps = await testDeps({ pin: healthyPin });
    for (const purpose of ["track", "topup", "pay_link", "not_me", "clients", "pin_reset"]) {
      expect(await otpOf(deps, { purpose })).toBe(false);
    }
  });

  it("on a pin_approve link: not for a healthy, recently active PIN", async () => {
    const deps = await testDeps({ pin: healthyPin });
    expect(await otpOf(deps)).toBe(false);
  });

  it("on a pin_approve link with no PIN state (none exists before PIN hashing): fail closed", async () => {
    const deps = await testDeps();
    expect(await otpOf(deps)).toBe(true);
  });

  it(`after ${String(INACTIVE_DAYS)} days without activity, or no recorded activity`, async () => {
    const stale = await testDeps({
      pin: { ...healthyPin, lastActivityAt: new Date(NOW - INACTIVE_DAYS * DAY) },
    });
    expect(await otpOf(stale)).toBe(true);
    const fresh = await testDeps({
      pin: { ...healthyPin, lastActivityAt: new Date(NOW - (INACTIVE_DAYS - 1) * DAY) },
    });
    expect(await otpOf(fresh)).toBe(false);
    const none = await testDeps({ pin: { ...healthyPin, lastActivityAt: undefined } });
    expect(await otpOf(none)).toBe(true);
  });

  it("after a PIN exposure", async () => {
    const deps = await testDeps({ pin: { ...healthyPin, exposureOtpPending: true } });
    expect(await otpOf(deps)).toBe(true);
  });

  it("after a PIN reset (its cooldown block), until a spend after it", async () => {
    const userId = uuidv7();
    const resetAfterSpend = await testDeps({ pin: healthyPin });
    resetAfterSpend.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - DAY) }),
    );
    expect(await otpOf(resetAfterSpend, { userId })).toBe(true);

    const spentSince = await testDeps({
      pin: { ...healthyPin, lastSpendAt: new Date(NOW - 1000) },
    });
    spentSince.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - DAY) }),
    );
    expect(await otpOf(spentSince, { userId })).toBe(false);

    const neverSpent = await testDeps({ pin: { ...healthyPin, lastSpendAt: undefined } });
    neverSpent.store.blocks.push(
      block({ kind: "inactive_reset", subjectId: userId, liftedAt: new Date(NOW - 1000) }),
    );
    expect(await otpOf(neverSpent, { userId })).toBe(true);
  });

  it("after a SIM-change block ended (by time or lifted), not while it runs", async () => {
    const userId = uuidv7();
    const ended = await testDeps({ pin: healthyPin });
    ended.store.blocks.push(
      block({
        kind: "sim_change",
        subjectId: userId,
        setAt: new Date(NOW - 4 * DAY),
        until: new Date(NOW - DAY),
      }),
    );
    expect(await otpOf(ended, { userId })).toBe(true);

    const lifted = await testDeps({ pin: healthyPin });
    lifted.store.blocks.push(
      block({
        kind: "sim_change",
        subjectId: userId,
        setAt: new Date(NOW - 2 * DAY - 1000),
        until: new Date(NOW + DAY),
        liftedAt: new Date(NOW - 1000),
      }),
    );
    expect(await otpOf(lifted, { userId })).toBe(true);

    const running = await testDeps({ pin: healthyPin });
    running.store.blocks.push(
      block({ kind: "sim_change", subjectId: userId, until: new Date(NOW + DAY) }),
    );
    expect(await otpOf(running, { userId })).toBe(false);

    const spentSince = await testDeps({
      pin: { ...healthyPin, lastSpendAt: new Date(NOW - 1000) },
    });
    spentSince.store.blocks.push(
      block({
        kind: "sim_change",
        subjectId: userId,
        setAt: new Date(NOW - 4 * DAY),
        until: new Date(NOW - DAY),
      }),
    );
    expect(await otpOf(spentSince, { userId })).toBe(false);
  });

  it("other blocks and other people's blocks do not ask for one", async () => {
    const userId = uuidv7();
    const deps = await testDeps({ pin: healthyPin });
    deps.store.blocks.push(
      block({ kind: "frozen", subjectId: userId, liftedAt: new Date(NOW - 1000) }),
      block({ kind: "post_reset_cap", subjectId: uuidv7() }),
      block({ kind: "step_up", subjectType: "staff_phone", subjectId: "+14165550123" }),
    );
    expect(await otpOf(deps, { userId })).toBe(false);
  });

  it("asks only for the kinds that matter, so unrelated blocks never push a reset out", async () => {
    const userId = uuidv7();
    const deps = await testDeps({ pin: healthyPin });
    deps.store.blocks.push(
      block({ kind: "post_reset_cap", subjectId: userId, setAt: new Date(NOW - DAY) }),
    );
    for (let i = 0; i < 80; i += 1) {
      deps.store.blocks.push(
        block({
          kind: "frozen",
          subjectId: userId,
          setAt: new Date(NOW - 1000 - i),
          liftedAt: new Date(NOW - 500),
        }),
      );
    }
    expect(await otpOf(deps, { userId })).toBe(true);
    expect(deps.store.kindQueries.at(-1)).toEqual([
      "inactive_reset",
      "post_reset_cap",
      "sim_change",
    ]);
  });
});

describe("resolveLink: what the page shows", () => {
  it("passes the PIN state on for the approve page", async () => {
    for (const state of ["ok", "locked", "reset_required"] as const) {
      const deps = await testDeps({ pin: { ...healthyPin, state } });
      const { token } = await addLink(deps.store);
      expect((await resolve(deps, { token })).pinState).toBe(state);
    }
  });

  it("takes the first name and language from user-service (a typed fake until step 7)", async () => {
    const deps = await testDeps();
    const { token, link } = await addLink(deps.store);
    const fake = createFake(userServiceMethods, {
      getById: ({ userId }) => ({
        userId,
        firstName: "Adaeze",
        language: "fr" as const,
        status: "active" as const,
        onboardingStep: "ACTIVE" as const,
        frozen: false,
      }),
    });
    const out = await resolve({ ...deps, profiles: userProfilesFrom(fake.stub) }, { token });
    expect(out).toMatchObject({ locale: "fr", firstName: "Adaeze" });
    expect(fake.calls).toEqual([
      { method: "getById", input: { userId: link.userId }, correlationId: cid },
    ]);
  });

  it("still opens the page in English without a name when user-service cannot answer", async () => {
    const deps = await testDeps();
    const { token } = await addLink(deps.store);
    const fake = createFake(userServiceMethods, {});
    fake.failNext("getById", { code: "NOT_FOUND" });
    const out = await resolve({ ...deps, profiles: userProfilesFrom(fake.stub) }, { token });
    expect(out.locale).toBe("en");
    expect(out).not.toHaveProperty("firstName");
  });
});
