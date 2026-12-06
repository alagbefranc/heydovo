import { authSecurityEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { CONSUMED } from "../src/events";
import { uuidv7 } from "../src/lib/ids";
import { key, meta, must, pendingUser, setup } from "./helpers";

const PHONE = "+12045550142";
interface Profile {
  userId: string;
  status: string;
  onboardingStep: string;
  verifiedAt?: string;
}

describe("createPending and the lookups", () => {
  it("creates a pending user once per number, with user.registered carrying no phone", async () => {
    const t = setup();
    const first = (await t.h.createPending(
      { phoneE164: PHONE, language: "fr", idempotencyKey: key() },
      meta(),
    )) as {
      user: Profile & { language: string };
      created: boolean;
    };
    expect(first).toMatchObject({
      created: true,
      user: { status: "pending", onboardingStep: "NEW", language: "fr", frozen: false },
    });
    const again = (await t.h.createPending(
      { phoneE164: PHONE, idempotencyKey: key() },
      meta(),
    )) as {
      user: Profile;
      created: boolean;
    };
    expect(again).toMatchObject({ created: false, user: { userId: first.user.userId } });
    expect(t.events("user.registered")).toHaveLength(1);
    expect(JSON.stringify(t.memory.state.events)).not.toContain("5550142");
    await expect(t.h.getByPhone({ phoneE164: PHONE }, meta())).resolves.toMatchObject({
      userId: first.user.userId,
    });
    await expect(t.h.getById({ userId: first.user.userId }, meta())).resolves.toMatchObject({
      phoneE164: PHONE,
    });
  });

  it("refuses both or neither identity, and unknown lookups are NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.h.createPending({ phoneE164: PHONE, bsuid: "CA.abc", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(t.h.createPending({ idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(t.h.getByPhone({ phoneE164: PHONE }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(t.h.getById({ userId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(t.h.getByBsuid({ bsuid: "CA.none" }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(t.h.getByPhone({ phoneE164: "2045550142" }, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("links a WhatsApp BSUID only after the phone's one-time code (auth.phone_verified)", async () => {
    const t = setup();
    const created = (await t.h.createPending(
      { bsuid: "CA.bsuid-1", idempotencyKey: key() },
      meta(),
    )) as { user: Profile };
    const id = created.user.userId;
    expect(created.user).not.toHaveProperty("phoneE164");
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-1" }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const repeat = (await t.h.createPending(
      { bsuid: "CA.bsuid-1", idempotencyKey: key() },
      meta(),
    )) as { user: Profile; created: boolean };
    expect(repeat).toMatchObject({ created: false, user: { userId: id } });
    await t.deliver(authSecurityEvents["auth.phone_verified"], { userId: id, phoneE164: PHONE });
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-1" }, meta())).resolves.toMatchObject({
      userId: id,
      phoneE164: PHONE,
    });
    expect(t.memory.state.users[0]?.pendingBsuid).toBeUndefined();
  });

  it("linking a BSUID to an account that holds the number needs its PIN too; the BSUID-only one is discarded (D-104 item 5, D-106)", async () => {
    for (const phoneFirst of [true, false]) {
      const t = setup();
      const bsuidUser = async () =>
        (
          (await t.h.createPending({ bsuid: "CA.bsuid-2", idempotencyKey: key() }, meta())) as {
            user: Profile;
          }
        ).user.userId;
      const holder = phoneFirst ? await pendingUser(t, PHONE) : undefined;
      const discarded = await bsuidUser();
      const target = holder ?? (await pendingUser(t, PHONE));
      await t.h.updateProfile(
        { userId: discarded, firstName: "Bea", idempotencyKey: key() },
        meta(),
      );
      // The code alone: no link, nothing discarded, no alert.
      await t.deliver(authSecurityEvents["auth.phone_verified"], {
        userId: discarded,
        phoneE164: PHONE,
      });
      await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-2" }, meta())).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(t.h.getById({ userId: discarded }, meta())).resolves.toMatchObject({
        status: "pending",
      });
      expect(t.events("user.whatsapp_linked")).toHaveLength(0);
      expect(t.lines.join("\n")).toContain("phone_taken");
      // The code and the holder's PIN: linked, the BSUID-only account discarded, the alert out.
      // Naming another account than the one holding the number links nothing.
      await t.deliver(authSecurityEvents["auth.phone_verified"], {
        userId: discarded,
        phoneE164: PHONE,
        holderUserId: discarded,
      });
      await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-2" }, meta())).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await t.deliver(authSecurityEvents["auth.phone_verified"], {
        userId: discarded,
        phoneE164: PHONE,
        holderUserId: target,
      });
      await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-2" }, meta())).resolves.toMatchObject({
        userId: target,
        phoneE164: PHONE,
      });
      // Never merged: the target keeps its own profile, the discarded one is a tombstone.
      const target_ = must(t.memory.state.users.find((u) => u.id === target));
      expect(target_.firstName).toBeUndefined();
      expect(target_.phoneVerifiedAt).toBeInstanceOf(Date);
      await expect(t.h.getById({ userId: discarded }, meta())).resolves.toMatchObject({
        status: "closed",
      });
      expect(t.events("user.closed").map((e) => (e.data as { userId: string }).userId)).toEqual([
        discarded,
      ]);
      expect(t.events("user.whatsapp_linked").map((e) => e.data)).toEqual([
        { userId: target, linkedAt: new Date(t.deps.now()).toISOString() },
      ]);
      expect(JSON.stringify(t.events("user.whatsapp_linked"))).not.toMatch(/bsuid|5550142/i);
      expect(t.lines.join("\n")).not.toContain("5550142");
    }
  });

  it("never links to an account that is Frozen or suspended, PIN or not (D-106)", async () => {
    for (const state of ["frozen", "suspended"] as const) {
      const t = setup();
      const target = await pendingUser(t, PHONE);
      if (state === "frozen") {
        await t.deliver(authSecurityEvents["security.block_set"], {
          subjectType: "user",
          subjectId: target,
          kind: "frozen",
        });
      } else {
        must(t.memory.state.users[0]).status = "suspended";
      }
      const created = (await t.h.createPending(
        { bsuid: "CA.bsuid-4", idempotencyKey: key() },
        meta(),
      )) as { user: Profile };
      await t.deliver(authSecurityEvents["auth.phone_verified"], {
        userId: created.user.userId,
        phoneE164: PHONE,
        holderUserId: target,
      });
      await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-4" }, meta())).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(t.events("user.whatsapp_linked")).toHaveLength(0);
      expect(t.events("user.closed")).toHaveLength(0);
    }
  });

  it('"That wasn\'t me" (a not_me freeze) removes a PIN-linked BSUID, never a code-only first link (D-106)', async () => {
    const t = setup();
    // A first link, code only: user A's own BSUID.
    const a = (
      (await t.h.createPending({ bsuid: "CA.bsuid-a", idempotencyKey: key() }, meta())) as {
        user: Profile;
      }
    ).user.userId;
    await t.deliver(authSecurityEvents["auth.phone_verified"], { userId: a, phoneE164: PHONE });
    // A second WhatsApp identity linked to A with A's PIN.
    const b = (
      (await t.h.createPending({ bsuid: "CA.bsuid-b", idempotencyKey: key() }, meta())) as {
        user: Profile;
      }
    ).user.userId;
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: b,
      phoneE164: PHONE,
      holderUserId: a,
    });
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-b" }, meta())).resolves.toMatchObject({
      userId: a,
    });
    // Another cause of freeze removes nothing.
    await t.deliver(authSecurityEvents["security.block_set"], {
      subjectType: "user",
      subjectId: a,
      kind: "frozen",
      cause: "factor_cancel",
    });
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-b" }, meta())).resolves.toMatchObject({
      userId: a,
    });
    await t.deliver(authSecurityEvents["security.block_set"], {
      subjectType: "user",
      subjectId: a,
      kind: "frozen",
      cause: "not_me",
    });
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-b" }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-a" }, meta())).resolves.toMatchObject({
      userId: a,
      frozen: true,
    });
  });

  it("a number whose account is closed is free: the BSUID user takes it", async () => {
    const t = setup();
    const closed = await pendingUser(t, PHONE);
    await t.h.closeAccount({ userId: closed, mode: "delete", idempotencyKey: key() }, meta());
    const created = (await t.h.createPending(
      { bsuid: "CA.bsuid-3", idempotencyKey: key() },
      meta(),
    )) as { user: Profile };
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: created.user.userId,
      phoneE164: PHONE,
    });
    await expect(t.h.getByBsuid({ bsuid: "CA.bsuid-3" }, meta())).resolves.toMatchObject({
      userId: created.user.userId,
      phoneE164: PHONE,
    });
    expect(t.events("user.closed")).toHaveLength(1);
  });

  it("a verified phone other than the user's own number is logged and ignored", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: id,
      phoneE164: "+12045550199",
    });
    expect(t.memory.state.users[0]?.phoneE164).toBe(PHONE);
    expect(t.memory.state.users[0]?.phoneVerifiedAt).toBeUndefined();
    expect(t.lines.join("\n")).toContain("phone_mismatch");
    expect(t.lines.join("\n")).not.toContain("5550199");
  });

  it("never writes to a closed account's tombstone (pin.set, a freeze)", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await t.h.closeAccount({ userId: id, mode: "delete", idempotencyKey: key() }, meta());
    const before = structuredClone(t.memory.state.users[0]);
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    await t.deliver(authSecurityEvents["security.block_set"], {
      subjectType: "user",
      subjectId: id,
      kind: "frozen",
    });
    expect(t.memory.state.users[0]).toEqual(before);
  });
});

describe("getCourierContact (D-131 item 1)", () => {
  it("answers only the first name and phone, the name absent when missing or blank", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    await expect(t.h.getCourierContact({ userId: id }, meta())).resolves.toEqual({
      phoneE164: PHONE,
    });
    await t.h.updateProfile({ userId: id, firstName: " Ama ", idempotencyKey: key() }, meta());
    await expect(t.h.getCourierContact({ userId: id }, meta())).resolves.toEqual({
      firstName: "Ama",
      phoneE164: PHONE,
    });
    must(t.memory.state.users.find((u) => u.id === id)).firstName = "   ";
    await expect(t.h.getCourierContact({ userId: id }, meta())).resolves.toEqual({
      phoneE164: PHONE,
    });
    // Suspended or Frozen: still answered (a paid order is still delivered; blocking orders is not
    // this method's job).
    const row = must(t.memory.state.users.find((u) => u.id === id));
    Object.assign(row, { firstName: "Ama", status: "suspended", frozenCount: 1 });
    await expect(t.h.getCourierContact({ userId: id }, meta())).resolves.toEqual({
      firstName: "Ama",
      phoneE164: PHONE,
    });
    expect(t.lines.join("\n")).not.toMatch(/Ama|5550142/);
  });

  it("is NOT_FOUND for an unknown user, a closed one, or one with no phone yet", async () => {
    const t = setup();
    await expect(t.h.getCourierContact({ userId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const bsuidOnly = (
      (await t.h.createPending({ bsuid: "CA.bsuid-9", idempotencyKey: key() }, meta())) as {
        user: { userId: string };
      }
    ).user.userId;
    await expect(t.h.getCourierContact({ userId: bsuidOnly }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const id = await pendingUser(t, PHONE);
    must(t.memory.state.users.find((u) => u.id === id)).status = "closed";
    await expect(t.h.getCourierContact({ userId: id }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(t.lines.join("\n")).not.toContain("5550142");
  });
});

describe("keyed writes (golden rule 9)", () => {
  it("a retry answers the same and changes nothing; the key with other input is refused", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const k = key();
    const a = await t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: k }, meta());
    const b = await t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: k }, meta());
    expect(b).toEqual(a);
    expect(t.events("user.updated")).toHaveLength(1);
    await expect(
      t.h.updateProfile({ userId: id, firstName: "Bea", idempotencyKey: k }, meta()),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("a refused write records nothing, so the same key can succeed later", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const k = key();
    must(t.memory.state.users[0]).frozenCount = 1;
    await expect(
      t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: k }, meta()),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    must(t.memory.state.users[0]).frozenCount = 0;
    await expect(
      t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: k }, meta()),
    ).resolves.toMatchObject({ firstName: "Ada" });
  });
});

describe("updateProfile", () => {
  it("names the fields that changed, never their values", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await expect(
      t.h.updateProfile(
        {
          userId: id,
          firstName: "Ada",
          language: "fr",
          fulfilmentDefault: "pickup",
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).resolves.toMatchObject({ firstName: "Ada", language: "fr", fulfilmentDefault: "pickup" });
    const [event] = t.events("user.updated");
    expect(event?.data).toEqual({
      userId: id,
      changedFields: ["firstName", "language", "fulfilmentDefault"],
    });
    expect(JSON.stringify(event)).not.toContain("Ada");
    expect(
      t.memory.state.events.every((e) => e.actor.kind === "user" || e.type === "user.registered"),
    ).toBe(true);
  });

  it("is refused while Frozen (security.block_set) and allowed again once lifted", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const block = { subjectType: "user" as const, subjectId: id, kind: "frozen" as const };
    await t.deliver(authSecurityEvents["security.block_set"], block);
    await expect(t.h.getById({ userId: id }, meta())).resolves.toMatchObject({ frozen: true });
    await expect(
      t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    // Two freezes, one lifted: still Frozen. Other block kinds change nothing.
    await t.deliver(authSecurityEvents["security.block_set"], block);
    await t.deliver(authSecurityEvents["security.block_set"], { ...block, kind: "locked" });
    await t.deliver(authSecurityEvents["security.block_lifted"], block);
    await expect(t.h.getById({ userId: id }, meta())).resolves.toMatchObject({ frozen: true });
    await t.deliver(authSecurityEvents["security.block_lifted"], block);
    await expect(
      t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: key() }, meta()),
    ).resolves.toMatchObject({ frozen: false });
  });

  it("a lift with no freeze counts nothing: a freeze after it still freezes (fails closed)", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const block = { subjectType: "user" as const, subjectId: id, kind: "frozen" as const };
    await t.deliver(authSecurityEvents["security.block_lifted"], block);
    expect(t.memory.state.users[0]?.frozenCount).toBe(0);
    await t.deliver(authSecurityEvents["security.block_set"], block);
    await expect(t.h.getById({ userId: id }, meta())).resolves.toMatchObject({ frozen: true });
  });

  it("an unknown user is NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.h.updateProfile({ userId: uuidv7(), firstName: "Ada", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("onboarding (docs/ALGORITHMS.md §10)", () => {
  it("moves forward, skips steps already done, merges what it collected", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await expect(
      t.h.setOnboardingStep(
        { userId: id, step: "LANGUAGE", data: { language: "fr" }, idempotencyKey: key() },
        meta(),
      ),
    ).resolves.toMatchObject({ step: "LANGUAGE" });
    await t.h.setOnboardingStep(
      { userId: id, step: "ADDRESS", data: { firstName: "Ada" }, idempotencyKey: key() },
      meta(),
    );
    await t.h.setOnboardingStep({ userId: id, step: "ADDRESS", idempotencyKey: key() }, meta());
    await t.h.setOnboardingStep(
      { userId: id, step: "SETUP_LINK_SENT", idempotencyKey: key() },
      meta(),
    );
    await expect(t.h.getOnboarding({ userId: id }, meta())).resolves.toMatchObject({
      step: "SETUP_LINK_SENT",
      data: { language: "fr", firstName: "Ada" },
    });
  });

  it("never goes back, never to VERIFIED by a call, never past it before verification", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await t.h.setOnboardingStep({ userId: id, step: "NAME", idempotencyKey: key() }, meta());
    for (const step of ["LANGUAGE", "VERIFIED", "WALLET_OFFERED", "ACTIVE"]) {
      await expect(
        t.h.setOnboardingStep({ userId: id, step, idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    }
    await expect(t.h.getOnboarding({ userId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

async function consent(
  t: ReturnType<typeof setup>,
  userId: string,
  kind: string,
  granted = true,
  version = "2026-11-01",
) {
  return t.h.recordConsent(
    { userId, kind, granted, version, method: "web", idempotencyKey: key() },
    meta(),
  );
}

/** The setup page's email, saved by auth-security (D-105: required; confirming it is not). */
const saveEmail = (t: ReturnType<typeof setup>, userId: string) =>
  t.h.saveEmailAddress(
    { userId, pendingId: uuidv7(), email: "ada@example.com", idempotencyKey: key() },
    meta(),
  );

describe("consents and the verified condition (D-079, D-105)", () => {
  it("records every version; consent.changed carries the version, never more", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await expect(consent(t, id, "terms", true, "2026-11-01")).resolves.toHaveProperty("consentId");
    await consent(t, id, "terms", true, "2027-01-15");
    await consent(t, id, "marketing_casl", false, "2026-11-01");
    expect(t.memory.state.consents.map((c) => c.version)).toEqual([
      "2026-11-01",
      "2027-01-15",
      "2026-11-01",
    ]);
    expect(t.events("consent.changed").map((e) => e.data)).toEqual([
      { userId: id, kind: "terms", granted: true, version: "2026-11-01" },
      { userId: id, kind: "terms", granted: true, version: "2027-01-15" },
      { userId: id, kind: "marketing_casl", granted: false, version: "2026-11-01" },
    ]);
    await expect(consent(t, uuidv7(), "terms")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("verified once phone, terms, privacy, PIN and an email are all in, in any order, with one user.verified", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveEmail(t, id);
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    await consent(t, id, "privacy");
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: id,
      phoneE164: "+12045550142",
    });
    expect(t.events("user.verified")).toHaveLength(0);
    await consent(t, id, "terms");
    expect(t.events("user.verified")).toHaveLength(1);
    await consent(t, id, "terms", true, "2027-01-15");
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    expect(t.events("user.verified")).toHaveLength(1);
    const profile = (await t.h.getById({ userId: id }, meta())) as Profile;
    expect(profile).toMatchObject({ status: "active", onboardingStep: "VERIFIED" });
    expect(typeof profile.verifiedAt).toBe("string");
    await expect(
      t.h.setOnboardingStep({ userId: id, step: "WALLET_OFFERED", idempotencyKey: key() }, meta()),
    ).resolves.toMatchObject({ step: "WALLET_OFFERED" });
    // D-156 item 5: the contract names VAULT_OFFERED, but the table's check does not allow it yet
    // (migration 0019); user-service's own PR moves the step and the table together.
    await expect(
      t.h.setOnboardingStep({ userId: id, step: "VAULT_OFFERED", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("reaches ACTIVE only with a first name on the profile (D-129, §10 NAME)", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveEmail(t, id);
    await consent(t, id, "terms");
    await consent(t, id, "privacy");
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: id,
      phoneE164: "+12045550142",
    });
    // Verified without a name: the Vault offer is fine, ACTIVE is not, nor a name only in the
    // onboarding data (the courier reads the profile).
    await t.h.setOnboardingStep(
      { userId: id, step: "WALLET_OFFERED", idempotencyKey: key() },
      meta(),
    );
    await expect(
      t.h.setOnboardingStep(
        { userId: id, step: "ACTIVE", data: { firstName: "Ada" }, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: key() }, meta());
    await expect(
      t.h.setOnboardingStep({ userId: id, step: "ACTIVE", idempotencyKey: key() }, meta()),
    ).resolves.toMatchObject({ step: "ACTIVE" });
  });

  it("never without pin.set, wallet or not; never with terms withdrawn", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveEmail(t, id);
    await consent(t, id, "terms");
    await consent(t, id, "privacy");
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: id,
      phoneE164: "+12045550142",
    });
    expect(t.events("user.verified")).toHaveLength(0);
    await consent(t, id, "terms", false, "2027-01-15");
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    expect(t.events("user.verified")).toHaveLength(0);
    await consent(t, id, "terms", true, "2027-01-15");
    expect(t.events("user.verified")).toHaveLength(1);
  });

  it("never without an email saved; the save completes it, unconfirmed, whatever came first (D-105)", async () => {
    for (const emailAt of [0, 1, 2, 3, 4]) {
      const t = setup();
      const id = await pendingUser(t);
      const steps = [
        () => consent(t, id, "terms"),
        () => consent(t, id, "privacy"),
        () =>
          t.deliver(authSecurityEvents["auth.phone_verified"], { userId: id, phoneE164: PHONE }),
        () => t.deliver(authSecurityEvents["pin.set"], { userId: id }),
      ];
      steps.splice(emailAt, 0, () => saveEmail(t, id));
      for (const [i, step] of steps.entries()) {
        await step();
        expect(t.events("user.verified")).toHaveLength(i === steps.length - 1 ? 1 : 0);
      }
      expect(t.memory.state.emails.map((e) => e.role)).toEqual(["pending"]);
    }
  });

  it("an email saved then removed before verification does not count (D-105)", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveEmail(t, id);
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    await consent(t, id, "terms");
    await consent(t, id, "privacy");
    await t.deliver(authSecurityEvents["auth.phone_verified"], { userId: id, phoneE164: PHONE });
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    expect(t.events("user.verified")).toHaveLength(0);
    await saveEmail(t, id);
    expect(t.events("user.verified")).toHaveLength(1);
    // Once verified, removing the email (a factor change, D-079) never unverifies.
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    expect(t.memory.state.users[0]?.verifiedAt).toBeInstanceOf(Date);
    expect(t.memory.state.users[0]?.emailSavedAt).toBeInstanceOf(Date);
  });

  it("never with an email but without pin.set", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await saveEmail(t, id);
    await consent(t, id, "terms");
    await consent(t, id, "privacy");
    await t.deliver(authSecurityEvents["auth.phone_verified"], { userId: id, phoneE164: PHONE });
    expect(t.events("user.verified")).toHaveLength(0);
    expect(t.memory.state.users[0]?.verifiedAt).toBeUndefined();
  });

  it("a redelivered event is handled once; an unknown user's event changes nothing", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const { envelope } = await t.deliver(authSecurityEvents["security.block_set"], {
      subjectType: "user",
      subjectId: id,
      kind: "frozen",
    });
    await expect(t.h.handleEvent(JSON.parse(JSON.stringify(envelope)))).resolves.toBe("duplicate");
    expect(t.memory.state.users[0]?.frozenCount).toBe(1);
    await expect(
      t.deliver(authSecurityEvents["pin.set"], { userId: uuidv7() }),
    ).resolves.toMatchObject({ outcome: "processed" });
  });

  it("consumes only events whose contract lists user-service (D-104 item 2)", () => {
    for (const def of Object.values(CONSUMED)) {
      expect(def.consumers as readonly string[]).toContain("user-service");
    }
  });

  it("an event outside the contract, or of a type not consumed, is refused", async () => {
    const t = setup();
    await expect(t.h.handleEvent({ type: "pin.set", data: {} })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(t.h.handleEvent({ type: "toString" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });
});
