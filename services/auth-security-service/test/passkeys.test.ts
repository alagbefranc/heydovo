import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { LIVE_CHALLENGES } from "../src/passkey-store";
import {
  issueRegistrationTicket,
  PASSKEY_CHECK_MINUTES,
  PASSKEY_PASS_MINUTES,
  passkeyLinkSource,
  REGISTRATION_TICKET_MINUTES,
  withPasskeyFactor,
} from "../src/passkeys";
import { noResetChecks } from "../src/pins";
import { pinStateFromTable } from "../src/sources";
import { addLink, meta, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { enrol, keyFor, ORIGIN, RP_ID, softwarePasskey } from "./passkey-helpers";
import type { SoftwarePasskey } from "./passkey-helpers";
import { pinRow } from "./pin-helpers";

/**
 * The passkey check on the `pin_reset` and `unfreeze` pages and passkey registration on the setup
 * page (D-076, D-081 B2, C3, C5; D-082 3.10; D-093): real WebAuthn ceremonies from a software P-256
 * authenticator, verified by `@simplewebauthn/server` against the stored public key.
 */

const MIN = 60_000;
const PIN = "482913";
const NEW_PIN = "730541";
const PHONE = "+14165550123";
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

async function deps(): Promise<TestDeps> {
  const d = await testDeps({ profile: { locale: "en", firstName: undefined, phoneE164: PHONE } });
  d.pinStates = pinStateFromTable(d.pinStore);
  // Wired as src/index.ts wires them, reading the deps' relying party when called.
  d.resetChecks = {
    factorPassed: (...args) =>
      withPasskeyFactor(noResetChecks, d.passkeys, d.webauthn).factorPassed(...args),
    useFactor: (...args) =>
      withPasskeyFactor(noResetChecks, d.passkeys, d.webauthn).useFactor(...args),
    simChange: () => Promise.resolve("unavailable"),
  };
  d.passkeyLinks = {
    findTicketByHash: (hash) => passkeyLinkSource(d).findTicketByHash(hash),
    hasCountingPasskey: (userId) => passkeyLinkSource(d).hasCountingPasskey(userId),
  };
  d.registrationTickets = (userId, linkId, resumed) =>
    issueRegistrationTicket(d, userId, linkId, {
      resumed: resumed !== undefined,
      limited: resumed?.limited,
    });
  return d;
}

async function resetLink(d: TestDeps, userId: string) {
  return addLink(d.store, {
    userId,
    purpose: "pin_reset",
    ...noRef,
    expiresAt: new Date(d.clock.now() + 30 * MIN),
  });
}

/** A person with a PIN, a counting passkey and a live `pin_reset` link. */
async function setUp(d: TestDeps) {
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN));
  const key = await softwarePasskey();
  const row = enrol(d.passkeys, userId, key);
  const { token, link } = await resetLink(d, userId);
  return { userId, key, row, token, link };
}

interface CheckOptions {
  options: Record<string, unknown> & { challenge: string };
  expiresAt: string;
}

const start = async (d: TestDeps, token: string) =>
  (await createHandlers(d).startPasskeyCheck({ token }, meta())) as CheckOptions;

async function startAndSign(
  d: TestDeps,
  token: string,
  key: SoftwarePasskey,
  options: Partial<Parameters<SoftwarePasskey["assert"]>[0]> = {},
) {
  const started = await start(d, token);
  return key.assert({
    challenge: started.options.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
    ...options,
  });
}

const finish = async (d: TestDeps, token: string, response: unknown) =>
  await createHandlers(d).finishPasskeyCheck({ token, response }, meta());

const setPin = (d: TestDeps, token: string, extra: Record<string, unknown> = {}) =>
  createHandlers(d).setPin({ token, pin: NEW_PIN, pinConfirm: NEW_PIN, ...extra }, meta());

describe("startPasskeyCheck", () => {
  it("answers options naming no passkey, UV required, with a challenge kept only as its hash", async () => {
    const d = await deps();
    const { userId, token, link } = await setUp(d);
    const out = await start(d, token);
    expect(out.options).toEqual({
      challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown,
      timeout: PASSKEY_CHECK_MINUTES * MIN,
      rpId: RP_ID,
      userVerification: "required",
    });
    expect(out.expiresAt).toBe(new Date(NOW + PASSKEY_CHECK_MINUTES * MIN).toISOString());
    const stored = d.passkeys.challenges[0];
    expect(stored).toMatchObject({ owner: { linkId: link.id }, userId, ceremony: "assert" });
    expect(stored?.challengeHash).toBe(await sha256HexOf(out.options.challenge));
    expect(JSON.stringify(d.passkeys.challenges)).not.toContain(out.options.challenge);
  });

  it("answers the same whether or not the person has a passkey that counts (no oracle)", async () => {
    const d = await deps();
    const cases = [
      undefined,
      { revokedAt: new Date(NOW - MIN) },
      { countsFrom: new Date(NOW + MIN) },
      { countsFrom: undefined },
      { cancelledAt: new Date(NOW - MIN) },
      { rpId: "other.heydovo.test" },
    ];
    const shapes = new Set<string>();
    for (const overrides of cases) {
      const userId = uuidv7();
      if (overrides !== undefined) enrol(d.passkeys, userId, await softwarePasskey(), overrides);
      const { token } = await resetLink(d, userId);
      const out = await start(d, token);
      shapes.add(JSON.stringify({ ...out.options, challenge: "c" }));
    }
    const { token } = await setUp(d);
    shapes.add(JSON.stringify({ ...(await start(d, token)).options, challenge: "c" }));
    expect(shapes.size).toBe(1);
  });

  it("refuses a link of another purpose, a used link and an expired one", async () => {
    const d = await deps();
    const { userId } = await setUp(d);
    const setup = await addLink(d.store, { userId, purpose: "setup", ...noRef });
    await expect(start(d, setup.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
    const used = await addLink(d.store, {
      userId,
      purpose: "pin_reset",
      ...noRef,
      usedAt: new Date(NOW - MIN),
    });
    await expect(start(d, used.token)).rejects.toMatchObject({ code: "LINK_USED" });
    const expired = await addLink(d.store, {
      userId,
      purpose: "pin_reset",
      ...noRef,
      expiresAt: new Date(NOW - 1),
    });
    await expect(start(d, expired.token)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    await expect(start(d, "not-a-token")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("answers UNAVAILABLE when the relying party is not configured", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    d.webauthn = undefined;
    await expect(start(d, token)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it(`keeps ${LIVE_CHALLENGES} live challenges per link: a looping caller cannot end the one being answered at once`, async () => {
    const d = await deps();
    const { key, token } = await setUp(d);
    const first = await start(d, token);
    await start(d, token);
    await start(d, token);
    // The person's challenge is still live after two more starts.
    const answer = await key.assert({
      challenge: first.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await expect(finish(d, token, answer)).resolves.toMatchObject({
      passkeyPass: expect.any(String) as unknown,
    });
    // A fourth live one ends the oldest.
    const d2 = await deps();
    const s2 = await setUp(d2);
    const oldest = await start(d2, s2.token);
    for (let i = 0; i < LIVE_CHALLENGES; i += 1) await start(d2, s2.token);
    expect(d2.passkeys.challenges.filter((c) => c.usedAt === undefined)).toHaveLength(
      LIVE_CHALLENGES,
    );
    const late = await s2.key.assert({
      challenge: oldest.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await expect(finish(d2, s2.token, late)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("finishPasskeyCheck", () => {
  it("a right assertion answers a one-time pass (only its hash kept) and keeps the new sign count", async () => {
    const d = await deps();
    const { row, key, token } = await setUp(d);
    const response = await startAndSign(d, token, key, { counter: 7 });
    const out = await finish(d, token, response);
    expect(out.passkeyPass).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.expiresAt).toBe(new Date(NOW + PASSKEY_PASS_MINUTES * MIN).toISOString());
    expect(row.signCount).toBe(7);
    const stored = d.passkeys.challenges[0];
    expect(stored?.usedAt).toBeDefined();
    expect(stored?.passHash).toBe(await sha256HexOf(out.passkeyPass));
    expect(JSON.stringify(d.passkeys.challenges)).not.toContain(out.passkeyPass);
    // The challenge was single use: the same assertion again finds none.
    await expect(finish(d, token, response)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  const failures: [string, Partial<Parameters<SoftwarePasskey["assert"]>[0]>][] = [
    ["another origin", { origin: "https://evil.example" }],
    ["a lookalike origin on the same site", { origin: "https://heydovo.test" }],
    ["another relying party", { rpId: "heydovo.test" }],
    ["no user verification", { userVerified: false }],
    ["a registration's client data", { type: "webauthn.create" }],
  ];
  for (const [name, change] of failures) {
    it(`refuses ${name} without spending the challenge`, async () => {
      const d = await deps();
      const { token } = await setUp(d);
      const key = await keyOf(d);
      const started = await start(d, token);
      const bad = await key.assert({
        challenge: started.options.challenge,
        origin: ORIGIN,
        rpId: RP_ID,
        ...change,
      });
      await expect(finish(d, token, bad)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(d.passkeys.challenges[0]?.usedAt).toBeUndefined();
      // The person's own right answer to the same challenge still passes.
      const good = await key.assert({
        challenge: started.options.challenge,
        origin: ORIGIN,
        rpId: RP_ID,
      });
      await expect(finish(d, token, good)).resolves.toMatchObject({
        passkeyPass: expect.any(String) as unknown,
      });
    });
  }

  it("garbage, an unknown passkey and someone else's spend nothing and answer the same", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    const key = await keyOf(d);
    const started = await start(d, token);
    const sign = (k: SoftwarePasskey) =>
      k.assert({ challenge: started.options.challenge, origin: ORIGIN, rpId: RP_ID });
    const good = await sign(key);
    const sig = good.response.signature;
    const flipped = `${sig.slice(0, -2)}${sig.endsWith("AA") ? "AB" : "AA"}`;
    const theirs = await softwarePasskey();
    enrol(d.passkeys, uuidv7(), theirs);
    const attempts = [
      { ...good, response: { ...good.response, signature: flipped } },
      { ...good, rawId: "AAAAAAAAAAAAAAAAAAAAAA" },
      await sign(await softwarePasskey()),
      await sign(theirs),
    ];
    const answers = new Set<string>();
    for (const attempt of attempts) {
      const error = (await finish(d, token, attempt).catch((e: unknown) => e)) as {
        code: string;
        message: string;
      };
      answers.add(`${error.code}:${error.message}`);
    }
    expect([...answers]).toHaveLength(1);
    expect([...answers][0]).toMatch(/^FORBIDDEN:/);
    expect(d.passkeys.challenges[0]?.usedAt).toBeUndefined();
    await expect(finish(d, token, good)).resolves.toMatchObject({
      passkeyPass: expect.any(String) as unknown,
    });
  });

  it("a person with no passkey fails exactly as one with the wrong passkey", async () => {
    const d = await deps();
    const none = uuidv7();
    const { token } = await resetLink(d, none);
    const started = await start(d, token);
    const stranger = await softwarePasskey();
    const noneError = (await finish(
      d,
      token,
      await stranger.assert({ challenge: started.options.challenge, origin: ORIGIN, rpId: RP_ID }),
    ).catch((e: unknown) => e)) as { code: string; message: string };
    const s = await setUp(d);
    const s2 = await start(d, s.token);
    const wrongError = (await finish(
      d,
      s.token,
      await stranger.assert({ challenge: s2.options.challenge, origin: ORIGIN, rpId: RP_ID }),
    ).catch((e: unknown) => e)) as { code: string; message: string };
    expect({ code: noneError.code, message: noneError.message }).toEqual({
      code: wrongError.code,
      message: wrongError.message,
    });
    expect(noneError.code).toBe("FORBIDDEN");
  });

  it("a sign count that went back flags the passkey, writes a security event, and it stops counting", async () => {
    const d = await deps();
    const { userId, row, token } = await setUp(d);
    row.signCount = 10;
    const key = await keyOf(d);
    await expect(
      finish(d, token, await startAndSign(d, token, key, { counter: 9 })),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(row.signCount).toBe(10);
    expect(row.flaggedAt).toBeDefined();
    expect(d.passkeys.securityEvents).toEqual([
      { subjectId: userId, kind: "passkey_counter_regressed", detail: { passkeyId: row.id } },
    ]);
    expect(await d.passkeys.countingPasskeys(userId, RP_ID)).toEqual([]);
  });

  it("a forged assertion with a low counter flags nothing (only a verified signature does)", async () => {
    const d = await deps();
    const { row, token } = await setUp(d);
    row.signCount = 10;
    const key = await keyOf(d);
    const bad = await startAndSign(d, token, key, { counter: 9, origin: "https://evil.example" });
    await expect(finish(d, token, bad)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(row.flaggedAt).toBeUndefined();
    expect(d.passkeys.securityEvents).toEqual([]);
  });

  it("refuses without a live challenge: never started, or expired", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    const key = await keyOf(d);
    const unstarted = await key.assert({ challenge: "x".repeat(43), origin: ORIGIN, rpId: RP_ID });
    await expect(finish(d, token, unstarted)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const late = await startAndSign(d, token, key);
    d.clock.advance(PASSKEY_CHECK_MINUTES * MIN);
    await expect(finish(d, token, late)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a challenge is bound to its link: another link of the same person cannot use it", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    const response = await startAndSign(d, token, await keyOf(d));
    const other = await resetLink(d, userId);
    await expect(finish(d, other.token, response)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a passkey of another relying party never counts (D-081 B2)", async () => {
    const d = await deps();
    const userId = uuidv7();
    const key = await softwarePasskey();
    enrol(d.passkeys, userId, key, { rpId: "secure.heydovo.com" });
    const { token } = await resetLink(d, userId);
    await expect(finish(d, token, await startAndSign(d, token, key))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await d.passkeys.countingPasskeys(userId, RP_ID)).toEqual([]);
  });

  it("never logs the token, the challenge, the assertion or the pass", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    const key = await keyOf(d);
    const bad = await startAndSign(d, token, key, { userVerified: false });
    await finish(d, token, bad).catch(() => undefined);
    const good = await startAndSign(d, token, key);
    const { passkeyPass } = await finish(d, token, good);
    const logs = d.logs.join("\n");
    for (const secret of [
      token,
      bad.response.signature,
      bad.response.clientDataJSON,
      passkeyPass,
    ]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe("the pass belongs to the browser that passed, not to the link (D-093, H1)", () => {
  async function passed(d: TestDeps) {
    const s = await setUp(d);
    const { passkeyPass } = await finish(
      d,
      s.token,
      await startAndSign(d, s.token, await keyOf(d)),
    );
    return { ...s, passkeyPass };
  }

  it("a second client holding the link alone can never set the PIN after the owner's pass", async () => {
    const d = await deps();
    const { token, passkeyPass } = await passed(d);
    await expect(setPin(d, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(setPin(d, token, { passkeyPass: "A".repeat(43) })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(d.hasher.hashes).toBe(0);
    await expect(setPin(d, token, { passkeyPass })).resolves.toEqual({ ok: true });
    // Used by the reset that it allowed.
    expect(d.passkeys.challenges[0]?.passUsedAt).toEqual(new Date(NOW));
  });

  it("an expired pass does nothing", async () => {
    const d = await deps();
    const { token, passkeyPass } = await passed(d);
    d.clock.advance(PASSKEY_PASS_MINUTES * MIN);
    await expect(setPin(d, token, { passkeyPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a pass is used once, and only on its own link", async () => {
    const d = await deps();
    const { userId, token, passkeyPass, link } = await passed(d);
    const other = await resetLink(d, userId);
    await expect(setPin(d, other.token, { passkeyPass })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const use = { linkId: link.id, userId, passHash: await sha256HexOf(passkeyPass), rpId: RP_ID };
    expect(await d.passkeys.usePass(use)).toBe(true);
    expect(await d.passkeys.usePass(use)).toBe(false);
    await expect(setPin(d, token, { passkeyPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a pass stops counting when its passkey is revoked", async () => {
    const d = await deps();
    const { row, token, passkeyPass } = await passed(d);
    row.revokedAt = new Date(NOW);
    await expect(setPin(d, token, { passkeyPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a PIN typo does not spend the pass (it is used only once the PIN rules pass)", async () => {
    const d = await deps();
    const { token, passkeyPass } = await passed(d);
    await expect(
      createHandlers(d).setPin({ token, pin: NEW_PIN, pinConfirm: "730542", passkeyPass }, meta()),
    ).rejects.toMatchObject({ code: "PIN_MISMATCH" });
    await expect(setPin(d, token, { passkeyPass })).resolves.toEqual({ ok: true });
  });
});

describe("unfreeze: the passkey replaces the texted code when one counts (D-093 item 2, D-082 3.10)", () => {
  async function frozen(d: TestDeps, options: { passkey: boolean; otp: boolean; rpId?: string }) {
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    const notMe = await addLink(d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + 72 * 60 * MIN),
    });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    const key = await softwarePasskey();
    if (options.passkey)
      enrol(d.passkeys, userId, key, options.rpId === undefined ? {} : { rpId: options.rpId });
    const { token, link } = await addLink(d.store, {
      userId,
      purpose: "unfreeze",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      ...(options.otp ? { otpVerifiedAt: new Date(NOW - 1000) } : {}),
    });
    return { userId, key, token, link };
  }
  const unfreeze = (d: TestDeps, token: string, extra: Record<string, unknown> = {}) =>
    createHandlers(d).unfreeze({ token, pin: PIN, ...extra }, meta());
  const resolve = async (d: TestDeps, token: string) =>
    (await createHandlers(d).resolveLink({ token }, meta())) as { otpRequired: boolean };

  it("with a counting passkey: the pass and the PIN, no texted code", async () => {
    const d = await deps();
    const { key, token } = await frozen(d, { passkey: true, otp: false });
    expect((await resolve(d, token)).otpRequired).toBe(false);
    const { passkeyPass } = await finish(d, token, await startAndSign(d, token, key));
    await expect(unfreeze(d, token, { passkeyPass })).resolves.toEqual({ ok: true });
  });

  it("with a counting passkey, the texted code is no substitute: without the pass FORBIDDEN, before any hash", async () => {
    const d = await deps();
    const { token } = await frozen(d, { passkey: true, otp: true });
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(unfreeze(d, token, { passkeyPass: "A".repeat(43) })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(d.hasher.verifies).toBe(0);
  });

  it("a second client holding only the unfreeze link cannot use the owner's pass", async () => {
    const d = await deps();
    const { key, token } = await frozen(d, { passkey: true, otp: false });
    await finish(d, token, await startAndSign(d, token, key));
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a wrong PIN spends the pass: each PIN try needs a new passkey check", async () => {
    const d = await deps();
    const { key, token } = await frozen(d, { passkey: true, otp: false });
    const { passkeyPass } = await finish(d, token, await startAndSign(d, token, key));
    await expect(
      createHandlers(d).unfreeze({ token, pin: "000111", passkeyPass }, meta()),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    await expect(unfreeze(d, token, { passkeyPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("without a counting passkey: the texted code as before (no downgrade either way)", async () => {
    const d = await deps();
    const { token } = await frozen(d, { passkey: false, otp: false });
    expect((await resolve(d, token)).otpRequired).toBe(true);
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "OTP_REQUIRED" });
    const ok = await frozen(d, { passkey: false, otp: true });
    await expect(unfreeze(d, ok.token)).resolves.toEqual({ ok: true });
  });

  it("a passkey of another relying party never blocks the code path", async () => {
    const d = await deps();
    const { token } = await frozen(d, { passkey: true, otp: true, rpId: "secure.heydovo.com" });
    expect((await resolve(d, token)).otpRequired).toBe(true);
    await expect(unfreeze(d, token)).resolves.toEqual({ ok: true });
  });

  it("a freeze cancels factors that do not count yet; a counting one stays", async () => {
    const d = await deps();
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    const counting = enrol(d.passkeys, userId, await softwarePasskey());
    const pending = enrol(d.passkeys, userId, await softwarePasskey(), {
      countsFrom: new Date(NOW + 71 * 60 * MIN),
    });
    const notMe = await addLink(d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    expect(pending).toMatchObject({ cancelledBy: "freeze", cancelledAt: new Date(NOW) });
    expect(counting.cancelledAt).toBeUndefined();
  });
});

describe("registering a passkey on the setup page (D-093 item 1)", () => {
  async function afterSetup(d: TestDeps) {
    const userId = uuidv7();
    const setup = await addLink(d.store, {
      userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    const out = await setPin(d, setup.token);
    return { userId, setup, out };
  }
  const startReg = async (d: TestDeps, token: string) =>
    (await createHandlers(d).startPasskeyRegistration({ token }, meta())) as {
      options: { challenge: string; user: { id: string; name: string }; [k: string]: unknown };
      expiresAt: string;
    };
  const finishReg = (d: TestDeps, token: string, response: unknown) =>
    createHandlers(d).finishPasskeyRegistration({ token, response }, meta());

  it("setPin on a setup link answers a 5-minute ticket, kept only as its hash", async () => {
    const d = await deps();
    const { userId, setup, out } = await afterSetup(d);
    expect(out.registrationTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.registrationExpiresAt).toBe(
      new Date(NOW + REGISTRATION_TICKET_MINUTES * MIN).toISOString(),
    );
    expect(d.passkeys.tickets).toHaveLength(1);
    expect(d.passkeys.tickets[0]).toMatchObject({
      userId,
      setupLinkId: setup.link.id,
      tokenHash: await sha256HexOf(out.registrationTicket ?? ""),
    });
    expect(JSON.stringify(d.passkeys.tickets)).not.toContain(out.registrationTicket);
    expect(d.logs.join("\n")).not.toContain(out.registrationTicket);
  });

  it("no ticket for a reset, nor without a configured relying party", async () => {
    const d = await deps();
    const s = await setUp(d);
    const { passkeyPass } = await finish(
      d,
      s.token,
      await startAndSign(d, s.token, await keyOf(d)),
    );
    expect(await setPin(d, s.token, { passkeyPass })).toEqual({ ok: true });
    const d2 = await deps();
    d2.webauthn = undefined;
    expect((await afterSetup(d2)).out).toEqual({ ok: true });
  });

  it("a secure link claiming the ticket's purpose is no ticket (tickets live in their own table)", async () => {
    const d = await deps();
    const forged = await addLink(d.store, {
      userId: uuidv7(),
      purpose: "passkey_register",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await expect(
      createHandlers(d).resolveLink({ token: forged.token }, meta()),
    ).rejects.toMatchObject({ code: "LINK_INVALID" });
  });

  it("the ticket resolves as a passkey_register page that needs no code", async () => {
    const d = await deps();
    const { userId, out } = await afterSetup(d);
    const view = await createHandlers(d).resolveLink({ token: out.registrationTicket }, meta());
    expect(view).toMatchObject({ purpose: "passkey_register", userId, otpRequired: false });
  });

  it("registers one passkey: attestation none, UV required, the exact relying party; it counts at once", async () => {
    const d = await deps();
    const { userId, out } = await afterSetup(d);
    const ticket = out.registrationTicket ?? "";
    const started = await startReg(d, ticket);
    expect(started.options).toMatchObject({
      rp: { id: RP_ID, name: "Hey Dovo" },
      attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: PASSKEY_CHECK_MINUTES * MIN,
    });
    // The user handle is opaque: never a name, phone or email.
    expect(started.options.user.name).toBe(started.options.user.id);
    expect(JSON.stringify(started.options)).not.toContain(PHONE);
    expect(d.passkeys.challenges[0]).toMatchObject({
      owner: { ticketId: d.passkeys.tickets[0]?.id },
      ceremony: "register",
    });
    const key = await softwarePasskey();
    const attestation = await key.register({
      challenge: started.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await expect(finishReg(d, ticket, attestation)).resolves.toEqual({ ok: true });
    const [row] = await d.passkeys.countingPasskeys(userId, RP_ID);
    expect(row).toMatchObject({
      userId,
      credentialId: key.credentialId,
      rpId: RP_ID,
      transports: ["internal", "hybrid"],
    });
    // One passkey per ticket.
    await expect(startReg(d, ticket)).rejects.toMatchObject({ code: "LINK_USED" });
    // The registered passkey then passes a check.
    const { token } = await resetLink(d, userId);
    await expect(finish(d, token, await startAndSign(d, token, key))).resolves.toMatchObject({
      passkeyPass: expect.any(String) as unknown,
    });
  });

  const regFailures: [string, Partial<Parameters<SoftwarePasskey["register"]>[0]>][] = [
    ["another origin", { origin: "https://evil.example" }],
    ["another relying party", { rpId: "heydovo.test" }],
    ["no user verification", { userVerified: false }],
    ["an assertion's client data", { type: "webauthn.get" }],
    ["another challenge", { challenge: "B".repeat(43) }],
  ];
  for (const [name, change] of regFailures) {
    it(`refuses a registration with ${name}, and the ticket stays usable`, async () => {
      const d = await deps();
      const { out } = await afterSetup(d);
      const ticket = out.registrationTicket ?? "";
      const started = await startReg(d, ticket);
      const key = await softwarePasskey();
      const bad = await key.register({
        challenge: started.options.challenge,
        origin: ORIGIN,
        rpId: RP_ID,
        ...change,
      });
      await expect(finishReg(d, ticket, bad)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(d.passkeys.passkeys).toEqual([]);
      expect(d.passkeys.tickets[0]?.usedAt).toBeUndefined();
    });
  }

  it("a credential already registered is refused", async () => {
    const d = await deps();
    const { out } = await afterSetup(d);
    const ticket = out.registrationTicket ?? "";
    const key = await softwarePasskey();
    enrol(d.passkeys, uuidv7(), key);
    const started = await startReg(d, ticket);
    const attestation = await key.register({
      challenge: started.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await expect(finishReg(d, ticket, attestation)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("holding the setup link alone registers nothing", async () => {
    const d = await deps();
    const { setup } = await afterSetup(d);
    await expect(startReg(d, setup.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
    const fresh = await addLink(d.store, {
      userId: uuidv7(),
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await expect(startReg(d, fresh.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
  });

  it("an expired ticket is LINK_EXPIRED, and a ticket is no check link", async () => {
    const d = await deps();
    const { out } = await afterSetup(d);
    const ticket = out.registrationTicket ?? "";
    await expect(start(d, ticket)).rejects.toMatchObject({ code: "LINK_INVALID" });
    d.clock.advance(REGISTRATION_TICKET_MINUTES * MIN);
    await expect(startReg(d, ticket)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
  });
});

/** The software passkey enrolled first in this store. */
async function keyOf(d: TestDeps): Promise<SoftwarePasskey> {
  const row = d.passkeys.passkeys[0];
  const key = row === undefined ? undefined : keyFor(row);
  if (key === undefined) throw new Error("no passkey enrolled");
  return Promise.resolve(key);
}

describe("the security re-pass (2026-12-02)", () => {
  const block = (d: TestDeps, userId: string, kind: "frozen" | "sim_change" | "locked") => {
    d.store.blocks.push({
      id: uuidv7(),
      subjectType: "user",
      subjectId: userId,
      kind,
      setAt: new Date(NOW - MIN),
      until: undefined,
      liftedAt: undefined,
    });
  };
  const startReg = (d: TestDeps, token: string) =>
    createHandlers(d).startPasskeyRegistration({ token }, meta());

  it("M-b: a freeze voids a live registration ticket; registration is refused", async () => {
    const d = await deps();
    const userId = uuidv7();
    const setup = await addLink(d.store, {
      userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    const { registrationTicket } = await setPin(d, setup.token);
    const ticket = registrationTicket ?? "";
    const notMe = await addLink(d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    expect(d.passkeys.tickets[0]?.usedAt).toEqual(new Date(NOW));
    await expect(startReg(d, ticket)).rejects.toMatchObject({ code: "LINK_USED" });
  });

  for (const kind of ["frozen", "sim_change", "locked"] as const) {
    it(`M-b: registration is FORBIDDEN while the person is ${kind}`, async () => {
      const d = await deps();
      const userId = uuidv7();
      const setup = await addLink(d.store, { userId, purpose: "setup", ...noRef });
      const issued = await issueRegistrationTicket(d, userId, setup.link.id);
      const ticket = issued?.registrationTicket ?? "";
      const started = (await createHandlers(d).startPasskeyRegistration(
        { token: ticket },
        meta(),
      )) as {
        options: { challenge: string };
      };
      const key = await softwarePasskey();
      const attestation = await key.register({
        challenge: started.options.challenge,
        origin: ORIGIN,
        rpId: RP_ID,
      });
      block(d, userId, kind);
      await expect(startReg(d, ticket)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        createHandlers(d).finishPasskeyRegistration(
          { token: ticket, response: attestation },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(d.passkeys.passkeys).toEqual([]);
    });
  }

  it("L-a: a flagged passkey still decides unfreezing: no downgrade to the code, staff instead", async () => {
    const d = await deps();
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    const notMe = await addLink(d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    enrol(d.passkeys, userId, await softwarePasskey(), { flaggedAt: new Date(NOW - MIN) });
    const { token } = await addLink(d.store, {
      userId,
      purpose: "unfreeze",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    await expect(createHandlers(d).unfreeze({ token, pin: PIN }, meta())).rejects.toMatchObject({
      code: "BLOCK_NOT_LIFTABLE",
    });
    expect(d.hasher.verifies).toBe(0);
  });

  it("L-b: without a configured relying party, asking whether a passkey counts is UNAVAILABLE", async () => {
    const d = await deps();
    const userId = uuidv7();
    const unfreezeLink = await addLink(d.store, {
      userId,
      purpose: "unfreeze",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    const s = await setUp(d);
    const { passkeyPass } = await finish(d, s.token, await startAndSign(d, s.token, s.key));
    d.webauthn = undefined;
    await expect(
      createHandlers(d).resolveLink({ token: unfreezeLink.token }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      createHandlers(d).unfreeze({ token: unfreezeLink.token, pin: PIN }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(setPin(d, s.token, { passkeyPass })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  });

  it("L-c: a valid assertion posted twice passes once and never flags the owner's passkey", async () => {
    const d = await deps();
    const { row, key, token } = await setUp(d);
    const response = await startAndSign(d, token, key, { counter: 7 });
    // Interleave the two posts the way a race would: the second reads the live challenge before
    // the first records its pass, and the passkey after.
    const store = d.passkeys;
    let liveCalls = 0;
    let countingCalls = 0;
    let secondReadLive!: () => void;
    const secondRead = new Promise<void>((resolve) => (secondReadLive = resolve));
    let firstDone!: () => void;
    const firstRecorded = new Promise<void>((resolve) => (firstDone = resolve));
    const liveChallenges = store.liveChallenges.bind(store);
    const countingPasskeys = store.countingPasskeys.bind(store);
    const recordPass = store.recordPass.bind(store);
    let recordCalls = 0;
    store.liveChallenges = async (...args) => {
      const out = await liveChallenges(...args);
      liveCalls += 1;
      if (liveCalls === 2) secondReadLive();
      return out;
    };
    store.countingPasskeys = async (...args) => {
      countingCalls += 1;
      if (countingCalls === 2) await firstRecorded;
      return countingPasskeys(...args);
    };
    store.recordPass = async (pass) => {
      recordCalls += 1;
      if (recordCalls === 1) await secondRead;
      const out = await recordPass(pass);
      if (recordCalls === 1) firstDone();
      return out;
    };
    const results = await Promise.allSettled([
      finish(d, token, response),
      finish(d, token, response),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(row.flaggedAt).toBeUndefined();
    expect(store.securityEvents).toEqual([]);
    expect(row.signCount).toBe(7);
  });
});

describe('setup resumed with the existing PIN (D-147, the owner\'s "email only, with wait")', () => {
  /** A person with a PIN (and a counting passkey or not) whose new setup link takes that PIN. */
  async function resumed(d: TestDeps, withPasskey: boolean) {
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    if (withPasskey) enrol(d.passkeys, userId, await softwarePasskey());
    const setup = await addLink(d.store, {
      userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    const out = await createHandlers(d).setPin({ token: setup.token, pin: PIN, pinConfirm: PIN }, meta());
    return { userId, ticket: out.registrationTicket ?? "" };
  } // prettier-ignore
  const registration = async (d: TestDeps, ticket: string, challenge: string) =>
    (await softwarePasskey()).register({ challenge, origin: ORIGIN, rpId: RP_ID });

  it("with a counting passkey: the ticket registers no passkey (start and finish FORBIDDEN, server-side)", async () => {
    const d = await deps();
    const { userId, ticket } = await resumed(d, true);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(createHandlers(d).startPasskeyRegistration({ token: ticket }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Even with a live registration challenge on the ticket (seeded: start never makes one here).
    const challenge = "A".repeat(43);
    await d.passkeys.startChallenge({
      id: uuidv7(),
      userId,
      owner: { ticketId: d.passkeys.tickets.at(-1)?.id ?? "" },
      ceremony: "register",
      challengeHash: await sha256HexOf(challenge),
      expiresAt: new Date(NOW + MIN),
    });
    const response = await registration(d, ticket, challenge);
    await expect(createHandlers(d).finishPasskeyRegistration({ token: ticket, response }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(d.passkeys.passkeys.filter((p) => p.userId === userId)).toHaveLength(1);
    expect(d.passkeys.challenges.filter((c) => c.usedAt !== undefined)).toHaveLength(0);
  }); // prettier-ignore

  it("with no factor counting yet: a resume registers a passkey that counts at once, as a first setup", async () => {
    const d = await deps();
    const { userId, ticket } = await resumed(d, false);
    const started = (await createHandlers(d).startPasskeyRegistration({ token: ticket }, meta())) as { options: { challenge: string } };
    const response = await registration(d, ticket, started.options.challenge);
    await expect(createHandlers(d).finishPasskeyRegistration({ token: ticket, response }, meta())).resolves.toEqual({ ok: true });
    expect(await d.passkeys.countingPasskeys(userId, RP_ID)).toHaveLength(1);
    expect(d.passkeys.outbox).toEqual([]);
  }); // prettier-ignore

  it("after a cancel, resumed tickets count toward 3 per 7 days and the fourth gives none (D-081 C16)", async () => {
    const d = await deps();
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    enrol(d.passkeys, userId, await softwarePasskey());
    // A factor added later that the person cancelled an hour ago.
    enrol(d.passkeys, userId, await softwarePasskey(), {
      countsFrom: undefined,
      waitsFrom: new Date(NOW - 2 * 60 * MIN),
      cancelledAt: new Date(NOW - 60 * MIN),
      cancelledBy: "customer",
    });
    const resume = async () => {
      const setup = await addLink(d.store, { userId, purpose: "setup", ...noRef, expiresAt: new Date(NOW + 30 * MIN), otpVerifiedAt: new Date(NOW - 1000) });
      return createHandlers(d).setPin({ token: setup.token, pin: PIN, pinConfirm: PIN }, meta());
    };
    for (let i = 0; i < 3; i += 1) {
      expect((await resume()).registrationTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    // The PIN still finishes setup; the addition is refused: no ticket.
    await expect(resume()).resolves.toEqual({ ok: true });
    expect(d.passkeys.tickets.filter((t) => t.userId === userId)).toHaveLength(3);
    // And the factor page sees them too.
    await expect(d.pinStore.transaction((tx) => tx.factorPagesLimited(userId))).resolves.toBe(true);
  }); // prettier-ignore
});
