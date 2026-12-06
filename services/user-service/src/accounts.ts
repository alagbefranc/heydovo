import { userServiceEvents } from "@heydovo/contracts";
import type { UserProfileField, userServiceMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, keyedWrite, isFrozen, live, profileOf, SYSTEM, userActor } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { Tx, UserRow } from "./store";

/**
 * Accounts: pending users, the profile, onboarding (docs/ALGORITHMS.md §10), consents with their
 * versions, and the verified condition (D-079). services/user-service/CLAUDE.md.
 */

type In<M extends keyof typeof userServiceMethods> = z.output<
  (typeof userServiceMethods)[M]["input"]
>;

/**
 * §10's order. VERIFIED is reached only from events; WALLET_OFFERED and ACTIVE only after it, and
 * ACTIVE only with a first name on the profile (D-129).
 */
export const STEPS = [
  "NEW",
  "LANGUAGE",
  "NAME",
  "ADDRESS",
  "SETUP_LINK_SENT",
  "VERIFIED",
  "WALLET_OFFERED",
  "ACTIVE",
] as const;
const VERIFIED_AT = STEPS.indexOf("VERIFIED");

export const getById = (deps: Deps, input: In<"getById">) =>
  deps.store.tx(userActor(input.userId), async (tx) => {
    const user = await tx.user(input.userId);
    if (user === undefined) throw refuse("NOT_FOUND");
    return profileOf(user);
  });

/**
 * order-booking's read for the courier and the summary (D-131 item 1): the first name (absent when
 * missing or blank, D-129) and the phone, nothing else. A closed user or one with no phone yet
 * (known only by BSUID) is NOT_FOUND.
 */
export const getCourierContact = (deps: Deps, input: In<"getCourierContact">) =>
  deps.store.tx(userActor(input.userId), async (tx) => {
    const user = live(await tx.user(input.userId));
    if (user.phoneE164 === undefined) throw refuse("NOT_FOUND");
    const firstName = user.firstName?.trim() ?? "";
    return { ...(firstName === "" ? {} : { firstName }), phoneE164: user.phoneE164 };
  });

export const getByPhone = (deps: Deps, input: In<"getByPhone">) =>
  deps.store.tx(SYSTEM, async (tx) => profileOf(live(await tx.userByPhone(input.phoneE164))));

export const getByBsuid = (deps: Deps, input: In<"getByBsuid">) =>
  deps.store.tx(SYSTEM, async (tx) => profileOf(live(await tx.userByBsuid(input.bsuid, false))));

/** First contact (system: nobody is known yet). An existing number or BSUID answers its user. */
export const createPending = (deps: Deps, input: In<"createPending">, correlationId: string) =>
  keyedWrite(deps, {
    actor: SYSTEM,
    method: "createPending",
    input,
    // The answer holds the phone number: it belongs to that user, so closing erases it.
    userId: (response: { user: { userId: string } }) => response.user.userId,
    work: async (tx) => {
      const existing =
        input.phoneE164 === undefined
          ? await tx.userByBsuid(input.bsuid ?? "", true)
          : await tx.userByPhone(input.phoneE164);
      if (existing !== undefined) return { user: profileOf(existing), created: false };
      const at = new Date(deps.now());
      const user: UserRow = {
        id: uuidv7(deps.now()),
        phoneE164: input.phoneE164,
        pendingBsuid: input.bsuid,
        language: input.language ?? "en",
        status: "pending",
        onboardingStep: "NEW",
        onboardingData: {},
        onboardingUpdatedAt: at,
        frozenCount: 0,
        createdAt: at,
      };
      await tx.insertUser(user);
      await emit(tx, deps.now, userServiceEvents["user.registered"], {
        data: {
          userId: user.id,
          ...(input.language === undefined ? {} : { language: input.language }),
        },
        actor: { kind: "system" },
        correlationId,
        idempotencyKey: input.idempotencyKey,
      });
      return { user: profileOf(user), created: true };
    },
  });

/** A user who may change their profile or addresses: not closed, not Frozen (§18). */
export async function changeable(tx: Tx, userId: string): Promise<UserRow> {
  const user = live(await tx.user(userId, true));
  if (isFrozen(user)) throw refuse("ACCOUNT_FROZEN");
  return user;
}

export async function updated(
  tx: Tx,
  deps: Deps,
  userId: string,
  changedFields: z.input<typeof UserProfileField>[],
  correlationId: string,
  idempotencyKey: string,
): Promise<void> {
  await emit(tx, deps.now, userServiceEvents["user.updated"], {
    data: { userId, changedFields },
    actor: { kind: "user", id: userId },
    correlationId,
    idempotencyKey,
  });
}

export const updateProfile = (deps: Deps, input: In<"updateProfile">, correlationId: string) =>
  keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "updateProfile",
    input,
    userId: input.userId,
    work: async (tx) => {
      const user = await changeable(tx, input.userId);
      const changed: z.input<typeof UserProfileField>[] = [];
      if (input.firstName !== undefined) {
        // A blank name is no name (D-129: the courier's drop-off name is never empty).
        if (input.firstName.trim() === "") throw refuse("VALIDATION_FAILED");
        user.firstName = input.firstName;
        changed.push("firstName");
      }
      if (input.language !== undefined) {
        user.language = input.language;
        changed.push("language");
      }
      if (input.fulfilmentDefault !== undefined) {
        user.fulfilmentDefault = input.fulfilmentDefault;
        changed.push("fulfilmentDefault");
      }
      await tx.saveUser(user);
      await updated(tx, deps, user.id, changed, correlationId, input.idempotencyKey);
      return profileOf(user);
    },
  });

const onboardingOf = (user: UserRow) => ({
  userId: user.id,
  step: user.onboardingStep,
  data: user.onboardingData,
  ...(user.reminderSentAt === undefined
    ? {}
    : { reminderSentAt: user.reminderSentAt.toISOString() }),
  updatedAt: user.onboardingUpdatedAt.toISOString(),
});

export const getOnboarding = (deps: Deps, input: In<"getOnboarding">) =>
  deps.store.tx(userActor(input.userId), async (tx) =>
    onboardingOf(live(await tx.user(input.userId))),
  );

export const setOnboardingStep = (deps: Deps, input: In<"setOnboardingStep">) =>
  keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "setOnboardingStep",
    input,
    userId: input.userId,
    work: async (tx) => {
      const user = live(await tx.user(input.userId, true));
      // D-156 item 5: in the contract, not in the table yet (migration 0019's check).
      if (input.step === "VAULT_OFFERED") throw refuse("INVALID_TRANSITION");
      const target = STEPS.indexOf(input.step);
      if (
        input.step === "VERIFIED" ||
        target < STEPS.indexOf(user.onboardingStep) ||
        (target > VERIFIED_AT && user.verifiedAt === undefined) ||
        // D-129: the courier needs a first name, so reaching ACTIVE needs one on the profile (§10
        // NAME). An older account already ACTIVE without one is asked at a delivery summary instead.
        (input.step === "ACTIVE" &&
          user.onboardingStep !== "ACTIVE" &&
          (user.firstName ?? "").trim() === "")
      ) {
        throw refuse("INVALID_TRANSITION");
      }
      user.onboardingStep = input.step;
      user.onboardingData = { ...user.onboardingData, ...input.data };
      user.onboardingUpdatedAt = new Date(deps.now());
      await tx.saveUser(user);
      return { step: user.onboardingStep, updatedAt: user.onboardingUpdatedAt.toISOString() };
    },
  });

/**
 * VERIFIED (D-079): the phone's one-time code, the latest terms and privacy choices granted, and a
 * PIN set; never without `pin.set`, wallet or not. Called after each of those changes, in its
 * transaction; `user.verified` goes out once.
 * shortcut: any version of terms and privacy counts; no "current version" setting exists yet
 * (admin-service, step 19) to require the newest one.
 */
export async function verifyIfComplete(
  tx: Tx,
  deps: Deps,
  user: UserRow,
  correlationId: string,
  idempotencyKey: string,
): Promise<void> {
  if (user.verifiedAt !== undefined || user.status === "closed") return;
  // D-105: an email saved too (confirming it is not needed to verify).
  if (
    user.phoneVerifiedAt === undefined ||
    user.pinSetAt === undefined ||
    user.emailSavedAt === undefined
  ) {
    return;
  }
  const consents = await tx.consents(user.id);
  const latest = (kind: string) => consents.filter((c) => c.kind === kind).at(-1)?.granted === true;
  if (!latest("terms") || !latest("privacy")) return;
  user.verifiedAt = new Date(deps.now());
  if (user.status === "pending") user.status = "active";
  if (STEPS.indexOf(user.onboardingStep) < VERIFIED_AT) {
    user.onboardingStep = "VERIFIED";
    user.onboardingUpdatedAt = user.verifiedAt;
  }
  await tx.saveUser(user);
  await emit(tx, deps.now, userServiceEvents["user.verified"], {
    data: { userId: user.id, verifiedAt: user.verifiedAt.toISOString() },
    actor: { kind: "system" },
    correlationId,
    idempotencyKey,
  });
}

export const recordConsent = (deps: Deps, input: In<"recordConsent">, correlationId: string) =>
  keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "recordConsent",
    input,
    userId: input.userId,
    work: async (tx) => {
      const user = live(await tx.user(input.userId, true));
      const at = new Date(deps.now());
      const consentId = uuidv7(deps.now());
      await tx.insertConsent({
        id: consentId,
        userId: user.id,
        kind: input.kind,
        version: input.version,
        granted: input.granted,
        method: input.method,
        source: input.source,
        at,
      });
      await emit(tx, deps.now, userServiceEvents["consent.changed"], {
        data: { userId: user.id, kind: input.kind, granted: input.granted, version: input.version },
        actor: { kind: "user", id: user.id },
        correlationId,
        idempotencyKey: input.idempotencyKey,
      });
      await verifyIfComplete(tx, deps, user, correlationId, `user.verified:${user.id}`);
      return { consentId, at: at.toISOString() };
    },
  });
