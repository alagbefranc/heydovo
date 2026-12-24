import { userServiceEvents } from "@heydovo/contracts";
import type { Envelope, ServiceName, userServiceMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, errorType, keyedWrite, live, profileOf, sqlState, SYSTEM, userActor } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { PrivacyRequestRow, Tx, UserRow } from "./store";

/**
 * Privacy requests and erasure coordination (docs/ALGORITHMS.md §22; Law 25, PIPEDA): exports,
 * closing an account, tracking every service's `privacy.erasure_completed` against the 30-day
 * deadline, an `erasure_overdue` review item after 7 days, legal holds.
 */

type In<M extends keyof typeof userServiceMethods> = z.output<
  (typeof userServiceMethods)[M]["input"]
>;

const DAY = 86_400_000;
export const ANSWER_DAYS = 30;
export const OVERDUE_DAYS = 7;

/** Every service in §22's table must answer: the consumers of `user.closed`, and this one. */
export const ERASING_SERVICES: readonly ServiceName[] = [
  ...userServiceEvents["user.closed"].consumers,
  "user-service" as const,
].sort();

const requestOf = (r: PrivacyRequestRow) => ({
  requestId: r.id,
  kind: r.kind,
  status: r.status,
  dueAt: r.dueAt.toISOString(),
});

/**
 * Opens an access or portability request, answered within 30 days. One open request per kind.
 * shortcut: how the export reaches the person (a `privacy` link or email) is undecided [CONFIRM
 * owner]; `collectExport` gathers this service's part for it.
 */
export const exportData = (deps: Deps, input: In<"exportData">) =>
  keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "exportData",
    input,
    userId: input.userId,
    work: async (tx) => {
      const user = live(await tx.user(input.userId, true));
      const open = await tx.privacyRequests(user.id);
      // One open request per kind, until it is answered or flagged overdue to staff.
      if (
        open.some(
          (r) =>
            r.kind === input.kind &&
            (r.status === "open" || r.status === "in_progress") &&
            r.overdueFlaggedAt === undefined,
        )
      ) {
        throw refuse("CONFLICT");
      }
      const at = new Date(deps.now());
      const row: PrivacyRequestRow = {
        id: uuidv7(deps.now()),
        userId: user.id,
        kind: input.kind,
        status: "open",
        createdAt: at,
        dueAt: new Date(at.getTime() + ANSWER_DAYS * DAY),
      };
      await tx.insertPrivacyRequest(row);
      return requestOf(row);
    },
  });

/**
 * Everything this service holds about a person (access and portability, Law 25). Runs as `system`
 * with the person's id bound in every read: the BSUIDs and the security emails are system-only
 * tables, so as the user they would read as empty.
 */
export const collectExport = (deps: Pick<Deps, "store">, userId: string) =>
  deps.store.tx(SYSTEM, async (tx) => {
    const user = await tx.user(userId);
    if (user === undefined) throw refuse("NOT_FOUND");
    const addresses = [];
    for (let after: string | undefined; ;) {
      const page = await tx.addresses(userId, after, 100);
      addresses.push(...page);
      if (page.length < 100) break;
      after = page.at(-1)?.id;
    }
    return {
      profile: profileOf(user),
      onboarding: { step: user.onboardingStep, data: user.onboardingData },
      addresses,
      consents: await tx.consents(userId),
      whatsappIds: await tx.bsuids(userId),
      securityEmails: (await tx.emails(userId)).filter((e) => e.removedAt === undefined),
      privacyRequests: await tx.privacyRequests(userId),
    };
  });

/**
 * Closes the account (D-021: the owner's privacy page, confirmed with an OTP at api-gateway).
 * Until step 12 there is no wallet (D-089): closing needs no open orders (order-booking) and nothing
 * is refunded; open card holds and `wallet.closeWallet` join at step 12. A staff closing's approvals
 * can only be redeemed by the wallet, so until then they are refused (APPROVAL_INVALID).
 * The users row stays as the tombstone (§22: the id and the closing date, the consents); the rest of
 * this service's part is erased right after (`eraseOwn`), or by the daily job if that fails.
 */
export async function closeAccount(deps: Deps, input: In<"closeAccount">, correlationId: string) {
  const out = await keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "closeAccount",
    input,
    userId: input.userId,
    prepare: async () => {
      if (input.approvalIds !== undefined) throw refuse("APPROVAL_INVALID");
      await deps.store.tx(userActor(input.userId), async (tx) => live(await tx.user(input.userId)));
      if (await deps.openOrders.hasOpen(input.userId)) throw refuse("OPEN_ORDERS");
    },
    work: async (tx) =>
      tombstone(tx, deps, live(await tx.user(input.userId, true)), {
        mode: input.mode,
        actor: { kind: "user", id: input.userId },
        correlationId,
        idempotencyKey: input.idempotencyKey,
      }),
  });
  try {
    await eraseOwn(deps, input.userId);
  } catch (error) {
    // The daily job finishes it (`closedNotErased`).
    deps.logger(correlationId).error("erase_own_failed", {
      errorType: errorType(error),
      sqlState: sqlState(error),
    });
  }
  return out;
}

/**
 * Closes a user in the transaction: the row becomes the tombstone (§22: the id and the closing; the
 * columns the schema requires get their defaults; everything else is nulled), a delete request
 * tracks every service's erasure and holds the number until messaging-gateway has answered (D-119
 * item 1; on the users row it could never be registered again), and `user.closed` asks them for it,
 * without the number. The caller erases this service's own part (`eraseOwn`, or `eraseOwnPart` in
 * the same transaction).
 */
export async function tombstone(
  tx: Tx,
  deps: Pick<Deps, "now">,
  user: UserRow,
  close: {
    mode: "delete" | "anonymise";
    actor: Envelope["actor"];
    correlationId: string;
    idempotencyKey: string;
  },
) {
  const closedAt = new Date(deps.now());
  const erasureDueAt = new Date(closedAt.getTime() + ANSWER_DAYS * DAY);
  await tx.saveUser({
    id: user.id,
    language: "en",
    status: "closed",
    onboardingStep: "NEW",
    onboardingData: {},
    onboardingUpdatedAt: closedAt,
    frozenCount: 0,
    closedAt,
    closeMode: close.mode,
    createdAt: user.createdAt,
  });
  await tx.insertPrivacyRequest(
    {
      id: uuidv7(deps.now()),
      userId: user.id,
      kind: "delete",
      status: "open",
      mode: close.mode,
      createdAt: closedAt,
      dueAt: erasureDueAt,
    },
    user.phoneE164,
  );
  await emit(tx, deps.now, userServiceEvents["user.closed"], {
    data: {
      userId: user.id,
      mode: close.mode,
      closedAt: closedAt.toISOString(),
      erasureDueAt: erasureDueAt.toISOString(),
    },
    actor: close.actor,
    correlationId: close.correlationId,
    idempotencyKey: close.idempotencyKey,
  });
  return {
    closedAt: closedAt.toISOString(),
    refundedCents: 0,
    remainderCents: 0,
    erasureDueAt: erasureDueAt.toISOString(),
  };
}

/**
 * The number whose messages messaging-gateway erases (D-119 item 2): the one the user's open delete
 * request holds, none for an account that had none or once messaging-gateway has answered.
 */
export const getErasureTarget = (deps: Pick<Deps, "store">, input: In<"getErasureTarget">) =>
  deps.store.tx(userActor(input.userId), async (tx) => {
    const target = await tx.erasureTarget(input.userId);
    if (target === undefined) throw refuse("NOT_FOUND");
    return target;
  });

/**
 * Records one service's answer; the request completes when every service has answered, and
 * messaging-gateway's drops the number (D-119 item 1). A repeat changes nothing. The person's row is
 * locked first: of two answers landing together, each would read the other's as missing and the
 * request would stay open for good.
 */
export async function recordErasureAnswer(
  tx: Tx,
  userId: string,
  service: string,
  now: Date,
): Promise<void> {
  await tx.user(userId, true);
  const request = (await tx.privacyRequests(userId)).find(
    (r) => r.kind === "delete" && r.status === "open",
  );
  if (request === undefined || !(ERASING_SERVICES as readonly string[]).includes(service)) return;
  await tx.addErasureAnswer(request.id, service);
  const answered = await tx.erasureAnswers(request.id);
  // By what is recorded, not by who answers now: a version before 0053 (a rollback) records
  // messaging-gateway's answer and leaves the number, and the table refuses to complete with it.
  if (answered.includes("messaging-gateway")) await tx.dropErasurePhone(request.id);
  if (ERASING_SERVICES.every((s) => answered.includes(s))) {
    request.status = "completed";
    request.completedAt = now;
    await tx.savePrivacyRequest(request);
  }
}

/** This service's own part of §22's table, then its own answer; two at once take turns. */
export const eraseOwn = (deps: Deps, userId: string) =>
  deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.user(userId, true);
      await tx.eraseOwnPart(userId);
      await recordErasureAnswer(tx, userId, "user-service", new Date(deps.now()));
    },
    "write",
  );

/**
 * The daily job: finish any own erasure a failure left behind; open an `erasure_overdue` review
 * item for a delete request still missing answers after 7 days (never while a legal hold is open:
 * the held service answers when the hold ends, §22, D-059; the query skips held ones) or for an
 * access or portability request past its due date (shortcut: the same item kind, naming this
 * service, until the review queue has one for exports [CONFIRM owner]); and erase security
 * addresses dropped more than 72 hours ago (D-100 item 3) with the keyed answers that hashed them.
 *
 * Each person, each request and each step is on its own: one that fails is logged (codes, counts
 * and request ids only) and taken again the next day, and never stops the others. Then the run
 * itself throws, so Cloudflare shows it as failed.
 */
export async function runDaily(deps: Deps, log: Logger): Promise<void> {
  const failedSteps: string[] = [];
  /** `work` answers how many of its people or requests failed. */
  const step = async (name: string, work: () => Promise<number>) => {
    try {
      const failed = await work();
      if (failed === 0) return;
      log.error("daily_job_failed", { step: name, failed });
    } catch (error) {
      log.error("daily_job_failed", {
        step: name,
        errorType: errorType(error),
        sqlState: sqlState(error),
      });
    }
    failedSteps.push(name);
  };
  await step("erase_own", async () => {
    let failed = 0;
    for (const id of await deps.store.tx(SYSTEM, (tx) => tx.closedNotErased(100))) {
      try {
        await eraseOwn(deps, id);
      } catch (error) {
        failed += 1;
        log.error("erase_own_failed", { errorType: errorType(error), sqlState: sqlState(error) });
      }
    }
    return failed;
  });
  await step("overdue", async () => {
    const before = new Date(deps.now() - OVERDUE_DAYS * DAY);
    const due = await deps.store.tx(SYSTEM, async (tx) => {
      const out = [];
      for (const request of await tx.overdueRequests(before, new Date(deps.now()))) {
        if (request.kind !== "delete") {
          out.push({ request, missing: ["user-service"] });
          continue;
        }
        const answered = await tx.erasureAnswers(request.id);
        out.push({ request, missing: ERASING_SERVICES.filter((s) => !answered.includes(s)) });
      }
      return out;
    });
    let failed = 0;
    for (const { request, missing } of due) {
      try {
        await deps.reviewItems.openErasureOverdue({
          userId: request.userId,
          requestId: request.id,
          missing,
        });
        // Only the flag: an answer completing the request meanwhile stays completed.
        await deps.store.tx(
          SYSTEM,
          (tx) => tx.flagOverdue(request.id, new Date(deps.now())),
          "write",
        );
      } catch (error) {
        failed += 1;
        log.error("erasure_overdue_unflagged", {
          requestId: request.id,
          missing,
          errorType: errorType(error),
          sqlState: sqlState(error),
        });
      }
    }
    return failed;
  });
  await step("purge_emails", async () => {
    await deps.store.tx(SYSTEM, (tx) => tx.purgeDroppedEmails(), "write");
    return 0;
  });
  if (failedSteps.length > 0) throw new Error(`daily job failed: ${failedSteps.join(", ")}`);
}
