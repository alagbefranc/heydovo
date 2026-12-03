import type { userServiceMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { verifyIfComplete } from "./accounts";
import { keyedWrite, live, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import type { EmailRow, Tx } from "./store";

/**
 * The person's security email addresses (D-094 item 1, D-095 item 1, D-096 items 7 and 8, D-099,
 * D-100): auth-security saves a pending address and confirms it; the confirmed one before it is
 * kept as the previous until auth-security drops it, never on a clock; a dropped address is
 * readable 72 hours for the "removed" alert only (`getSecurityEmail` `removed: true`), then erased
 * (the reads stop at 72 hours, the daily job deletes). Private: the address is never in a profile,
 * an event, an error or a log. These run as `system`: the tables are reached only through the two
 * private entrypoints (auth-security's and notification-service's).
 */

type In<M extends keyof typeof userServiceMethods> = z.output<
  (typeof userServiceMethods)[M]["input"]
>;

const held = (rows: EmailRow[]) => rows.filter((e) => e.removedAt === undefined);

async function owner(tx: Tx, userId: string): Promise<EmailRow[]> {
  live(await tx.user(userId, true));
  return tx.emails(userId);
}

/**
 * The first saved address completes the verified condition (D-105: required at setup, confirmed
 * or not), so the save may be the last piece; `user.verified` is never sent before it.
 */
async function emailSaved(
  tx: Tx,
  deps: Deps,
  input: In<"saveEmailAddress">,
  correlationId: string,
) {
  const user = live(await tx.user(input.userId, true));
  if (user.emailSavedAt !== undefined) return;
  user.emailSavedAt = new Date(deps.now());
  await tx.saveUser(user);
  await verifyIfComplete(tx, deps, user, correlationId, `verified:${input.pendingId}`);
}

/** Kept as pending beside any confirmed one; a newer pending replaces an older one. */
export const saveEmailAddress = (
  deps: Deps,
  input: In<"saveEmailAddress">,
  correlationId: string,
) =>
  keyedWrite(deps, {
    actor: SYSTEM,
    method: "saveEmailAddress",
    input,
    userId: input.userId,
    work: async (tx) => {
      const rows = await owner(tx, input.userId);
      const same = rows.find((e) => e.id === input.pendingId);
      if (same !== undefined) {
        // Saved already (another key): `saved` only if it is still this pending address.
        if (same.role !== "pending" || same.removedAt !== undefined || same.email !== input.email) {
          throw refuse("NOT_FOUND");
        }
      } else {
        // Never confirmed, so never alerted about: gone at once.
        for (const old of held(rows).filter((e) => e.role === "pending"))
          await tx.deleteEmail(old.id);
        await tx.insertEmail({
          id: input.pendingId,
          userId: input.userId,
          email: input.email,
          role: "pending",
          createdAt: new Date(deps.now()),
        });
        await emailSaved(tx, deps, input, correlationId);
      }
      return { saved: true as const };
    },
  });

/** The pending one becomes confirmed; the confirmed one before it becomes the previous. */
export const confirmEmailAddress = (deps: Deps, input: In<"confirmEmailAddress">) =>
  keyedWrite(deps, {
    actor: SYSTEM,
    method: "confirmEmailAddress",
    input,
    userId: input.userId,
    work: async (tx) => {
      const rows = held(await owner(tx, input.userId));
      const pending = rows.find((e) => e.role === "pending" && e.id === input.pendingId);
      if (pending === undefined) throw refuse("NOT_FOUND");
      const now = new Date(deps.now());
      // One previous per person: auth-security allows one email change at a time (D-104 item 7),
      // so a new address is confirmed only after the replacement before it was cancelled (the
      // previous is confirmed again, no previous left) or counted (the previous is superseded,
      // counts for nothing, and only waits for auth-security's drop): dropping it here loses no
      // address that still counts.
      for (const e of rows.filter((r) => r.role === "previous")) {
        await tx.saveEmail({ ...e, removedAt: now });
      }
      for (const e of rows.filter((r) => r.role === "confirmed")) {
        await tx.saveEmail({ ...e, role: "previous" });
      }
      await tx.saveEmail({ ...pending, role: "confirmed" });
      return { confirmed: true as const };
    },
  });

/**
 * Without `emailId`, drops every address (the email factor removed); with it, only that one, and
 * when it was the confirmed one the previous is confirmed again (a cancelled replacement).
 */
export const removeEmailAddress = (deps: Deps, input: In<"removeEmailAddress">) =>
  keyedWrite(deps, {
    actor: SYSTEM,
    method: "removeEmailAddress",
    input,
    userId: input.userId,
    work: async (tx) => {
      const rows = held(await owner(tx, input.userId));
      const now = new Date(deps.now());
      const dropped = rows.filter((e) => input.emailId === undefined || e.id === input.emailId);
      // A pending address was never confirmed, so never alerted about: gone at once.
      for (const e of dropped) {
        if (e.role === "pending") await tx.deleteEmail(e.id);
        else await tx.saveEmail({ ...e, removedAt: now });
      }
      const previous = rows.find((e) => e.role === "previous");
      const restored =
        input.emailId !== undefined && dropped[0]?.role === "confirmed" && previous !== undefined;
      if (restored) await tx.saveEmail({ ...previous, role: "confirmed" });
      // D-105: before verification, the condition needs an address held now (pending or
      // confirmed); once verified, removing the email (a factor change) never unverifies.
      const stillHeld =
        restored ||
        rows.some((e) => !dropped.includes(e) && (e.role === "pending" || e.role === "confirmed"));
      const user = live(await tx.user(input.userId, true));
      if (!stillHeld && user.verifiedAt === undefined && user.emailSavedAt !== undefined) {
        user.emailSavedAt = undefined;
        await tx.saveUser(user);
      }
      return { removed: true as const };
    },
  });

export const getSecurityEmail = (deps: Deps, input: In<"getSecurityEmail">) =>
  deps.store.tx(SYSTEM, async (tx) => {
    const rows = (await tx.emails(input.userId)).filter(
      (e) =>
        e.role === input.which &&
        (input.pendingId === undefined || e.id === input.pendingId) &&
        (input.removed === true) === (e.removedAt !== undefined),
    );
    const newest = rows.sort(
      (a, b) => (b.removedAt ?? b.createdAt).getTime() - (a.removedAt ?? a.createdAt).getTime(),
    )[0];
    if (newest === undefined) throw refuse("NOT_FOUND");
    return { email: newest.email };
  });
