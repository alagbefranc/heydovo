import { factorCounts } from "./passkey-helpers";
import { uuidv7 } from "../src/lib/ids";
import type {
  EmailChallengeRow,
  EmailPassUse,
  EmailStore,
  NewEmailChallenge,
} from "../src/email-store";
import { NOW } from "./helpers";

/** The memory twin of the email tables (0014), as the Postgres store behaves. */

export interface StoredEmail {
  id: string;
  userId: string;
  addressHash: string;
  /** The EMAIL_HASH_KEY version that made the hash (D-095 item 2). */
  keyVersion: number;
  confirmedAt: Date | undefined;
  removedAt: Date | undefined;
  /** The factor's state (factor_state): undefined while it waits. */
  countsFrom: Date | undefined;
  /** Added later from the factor page (0017): it waits 72 hours from here. */
  waitsFrom?: Date;
  cancelledAt: Date | undefined;
  cancelledBy: "customer" | "staff" | "freeze" | "replaced" | undefined;
  /** The email_confirm link sent to it (0016). */
  confirmLinkId?: string;
}

export interface StoredEmailChallenge extends EmailChallengeRow {
  createdAt: Date;
  endedAt: Date | undefined;
  passedAt: Date | undefined;
  emailFactorId: string | undefined;
  passHash: string | undefined;
  passExpiresAt: Date | undefined;
  passUsedAt: Date | undefined;
  voidedAt: Date | undefined;
  /** 0056 (D-251). */
  idempotencyKey: string | undefined;
  handovers: number;
  handedOverAt: Date | undefined;
}

export interface MemoryEmailStore extends EmailStore {
  emails: StoredEmail[];
  challenges: StoredEmailChallenge[];
  failures: { userId: string; at: Date }[];
}

const DAY = 24 * 3_600_000;

/** A freeze, inside its transaction: live challenges end and unused passes are voided. */
export function voidEmailCodes(store: MemoryEmailStore, userId: string, now: number): number {
  let n = 0;
  for (const row of store.challenges) {
    if (row.userId !== userId || row.voidedAt !== undefined) continue;
    const liveChallenge = row.endedAt === undefined && row.expiresAt.getTime() > now;
    const livePass =
      row.passHash !== undefined &&
      row.passUsedAt === undefined &&
      (row.passExpiresAt?.getTime() ?? 0) > now;
    if (liveChallenge || livePass) {
      row.endedAt ??= new Date(now);
      row.voidedAt = new Date(now);
      n += 1;
    }
  }
  return n;
}

/** A freeze or the cancel link, inside its transaction: an email factor that does not count yet. */
export function cancelPendingEmails(
  store: MemoryEmailStore,
  userId: string,
  now: number,
  by: "freeze" | "customer",
): void {
  for (const email of store.emails) {
    if (email.userId !== userId || email.cancelledAt !== undefined) continue;
    if (by === "customer" && email.waitsFrom === undefined) continue;
    if (!factorCounts(email, now)) {
      email.cancelledAt = new Date(now);
      // A confirmed one waits for user-service's drop (D-100 item 2).
      if (email.confirmedAt === undefined) email.removedAt ??= new Date(now);
      email.cancelledBy = by;
    }
  }
}

export function memoryEmailStore(now: () => number = () => NOW): MemoryEmailStore {
  const emails: StoredEmail[] = [];
  const challenges: StoredEmailChallenge[] = [];
  const failures: { userId: string; at: Date }[] = [];

  const countsAlone = (email: StoredEmail): boolean =>
    email.confirmedAt !== undefined && email.removedAt === undefined && factorCounts(email, now());
  // Superseded once a newer email of the person counts (D-099 item 1; rows in creation order).
  const counts = (email: StoredEmail): boolean =>
    countsAlone(email) &&
    !emails
      .slice(emails.indexOf(email) + 1)
      .some((newer) => newer.userId === email.userId && countsAlone(newer));

  const live = (row: StoredEmailChallenge): boolean =>
    row.endedAt === undefined && row.expiresAt.getTime() > now();

  // Locked for 24 hours from any wrong try that was the tenth within 24 hours.
  const isLocked = (userId: string): boolean => {
    const t = now();
    const mine = failures.filter((f) => f.userId === userId).map((f) => f.at.getTime());
    return mine.some(
      (at) => at > t - DAY && mine.filter((other) => other > at - DAY && other <= at).length >= 10,
    );
  };

  const passRow = async (use: EmailPassUse) => {
    await Promise.resolve();
    return challenges.find(
      (row) =>
        row.linkId === use.linkId &&
        row.userId === use.userId &&
        row.passHash === use.passHash &&
        row.passUsedAt === undefined &&
        row.voidedAt === undefined &&
        (row.passExpiresAt?.getTime() ?? 0) > now() &&
        emails.some((email) => email.id === row.emailFactorId && counts(email)),
    );
  };

  return {
    emails,
    challenges,
    failures,
    droppable: (userId) =>
      Promise.resolve(
        emails
          .filter(
            (row) =>
              row.userId === userId &&
              row.confirmedAt !== undefined &&
              row.removedAt === undefined &&
              (row.cancelledAt !== undefined ||
                emails
                  .slice(emails.indexOf(row) + 1)
                  .some((newer) => newer.userId === userId && countsAlone(newer))),
          )
          .map((row) => row.id),
      ),
    removeDropped: (emailId) => {
      const row = emails.find((e) => e.id === emailId);
      if (row !== undefined) row.removedAt ??= new Date(now());
      return Promise.resolve();
    },
    countingEmail: (userId) => {
      const email = emails.find((row) => row.userId === userId && counts(row));
      return Promise.resolve(
        email === undefined
          ? undefined
          : { id: email.id, addressHash: email.addressHash, keyVersion: email.keyVersion },
      );
    },
    locked: (userId) => Promise.resolve(isLocked(userId)),
    startChallenge: (challenge: NewEmailChallenge, maxSends, since) => {
      const { linkId, userId, idempotencyKey: key } = challenge;
      const current = challenges.filter((row) => row.linkId === linkId && live(row)).at(-1);
      const known = challenges.some(
        (row) => row.linkId === linkId && row.userId === userId && row.idempotencyKey === key,
      );
      if (key !== undefined && known && current !== undefined) {
        return Promise.resolve({ id: current.id, expiresAt: current.expiresAt });
      }
      const sent = challenges.filter(
        (row) => row.userId === challenge.userId && row.createdAt.getTime() > since.getTime(),
      ).length;
      if (sent >= maxSends) return Promise.resolve("limit" as const);
      for (const row of challenges) {
        if (row.linkId === challenge.linkId) row.endedAt ??= new Date(now());
      }
      challenges.push({
        ...challenge,
        idempotencyKey: key,
        handovers: 0,
        handedOverAt: undefined,
        attempts: 0,
        createdAt: new Date(now()),
        endedAt: undefined,
        passedAt: undefined,
        emailFactorId: undefined,
        passHash: undefined,
        passExpiresAt: undefined,
        passUsedAt: undefined,
        voidedAt: undefined,
      });
      return Promise.resolve("started" as const);
    },
    claimHandover: (id, max, gapSeconds) => {
      const row = challenges.find((c) => c.id === id);
      if (
        row?.idempotencyKey === undefined ||
        row.handedOverAt !== undefined ||
        !live(row) ||
        row.handovers >= max ||
        now() < row.createdAt.getTime() + row.handovers * gapSeconds * 1000
      ) {
        return Promise.resolve(undefined);
      }
      row.handovers += 1;
      const { codeHash, expiresAt, handovers } = row;
      return Promise.resolve({ codeHash, expiresAt, handovers });
    },
    markHandedOver: (id) => {
      const row = challenges.find((c) => c.id === id && c.voidedAt === undefined);
      if (row !== undefined) row.handedOverAt ??= new Date(now());
      return Promise.resolve();
    },
    endChallenge: (id) => {
      const row = challenges.find((c) => c.id === id);
      if (row !== undefined) row.endedAt ??= new Date(now());
      return Promise.resolve();
    },
    liveChallenge: (linkId) => {
      const rows = challenges.filter((row) => row.linkId === linkId && live(row));
      const row = rows.at(-1);
      return Promise.resolve(row === undefined ? undefined : { ...row });
    },
    // As on Postgres: the lock is checked again inside the write (one JS turn, so no interleaving).
    recordWrong: (challengeId, userId, maxAttempts) => {
      if (isLocked(userId)) return Promise.resolve("locked" as const);
      const row = challenges.find((c) => c.id === challengeId && c.userId === userId);
      if (row === undefined || !live(row) || row.attempts >= maxAttempts) {
        return Promise.resolve(undefined);
      }
      row.attempts += 1;
      const ended = row.attempts >= maxAttempts;
      if (ended) row.endedAt = new Date(now());
      failures.push({ userId, at: new Date(now()) });
      return Promise.resolve({ attempts: row.attempts, ended });
    },
    recordPass: (pass) => {
      if (isLocked(pass.userId)) return Promise.resolve("locked" as const);
      const row = challenges.find((c) => c.id === pass.challengeId && c.userId === pass.userId);
      if (row === undefined || !live(row) || row.attempts >= pass.maxAttempts) {
        return Promise.resolve("ended" as const);
      }
      row.endedAt = new Date(now());
      row.passedAt = new Date(now());
      row.emailFactorId = pass.emailFactorId;
      row.passHash = pass.passHash;
      row.passExpiresAt = pass.passExpiresAt;
      return Promise.resolve("recorded" as const);
    },
    passValid: async (use) => (await passRow(use)) !== undefined,
    usePass: async (use) => {
      const row = await passRow(use);
      if (row === undefined) return false;
      row.passUsedAt = new Date(now());
      return true;
    },
  };
}

/** A confirmed email that counts now (a factor added at setup, D-079). */
export function confirmedEmail(
  store: MemoryEmailStore,
  userId: string,
  overrides: Partial<StoredEmail> = {},
): StoredEmail {
  const row: StoredEmail = {
    id: uuidv7(),
    userId,
    addressHash: "cd".repeat(32),
    keyVersion: 1,
    confirmedAt: new Date(NOW - 60_000),
    removedAt: undefined,
    countsFrom: new Date(NOW - 60_000),
    cancelledAt: undefined,
    cancelledBy: undefined,
    ...overrides,
  };
  store.emails.push(row);
  return row;
}
