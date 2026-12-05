import type { SetupEmailStore } from "../src/setup-email-store";
import { factorCounts } from "./passkey-helpers";
import type { MemoryEmailStore } from "./email-helpers";
import type { MemoryStore } from "./helpers";
import type { MemoryPasskeyStore } from "./passkey-helpers";

/**
 * The memory twin of `postgresSetupEmailStore` (0016), on the same rows as the other memory stores
 * (links, tickets, emails), so a freeze in tests voids and cancels what the real one does. Each
 * method checks everything before it changes anything: a refusal changes nothing.
 */
export function memorySetupEmailStore(
  store: MemoryStore,
  passkeys: MemoryPasskeyStore,
  emails: MemoryEmailStore,
  now: () => number,
): SetupEmailStore {
  return {
    add(email) {
      const ticket = passkeys.tickets.find((t) => t.id === email.ticketId);
      if (
        ticket === undefined ||
        ticket.emailUsedAt !== undefined ||
        ticket.expiresAt.getTime() <= now()
      ) {
        return Promise.resolve("used" as const);
      }
      const current = emails.emails.filter(
        (e) => e.userId === email.userId && e.removedAt === undefined,
      );
      if (
        (email.added === undefined || email.keepConfirmed === true) &&
        current.some((e) => e.confirmedAt !== undefined)
      ) {
        return Promise.resolve("confirmed" as const);
      }
      // A replacement still waiting (beside another confirmed email), as EMAIL_WAITING_SQL.
      if (
        current.some(
          (e) =>
            e.waitsFrom !== undefined &&
            (e.cancelledAt === undefined ? !factorCounts(e, now()) : e.confirmedAt !== undefined) &&
            current.some((o) => o.id !== e.id && o.confirmedAt !== undefined),
        )
      ) {
        return Promise.resolve("waiting" as const);
      }
      const at = new Date(now());
      for (const old of current.filter((e) => e.confirmedAt === undefined)) {
        old.removedAt = at;
        if (old.cancelledAt === undefined) {
          old.cancelledAt = at;
          old.cancelledBy = "replaced";
        }
        const link = store.links.find((l) => l.id === old.confirmLinkId);
        if (link !== undefined && link.usedAt === undefined) link.usedAt = at;
      }
      ticket.emailUsedAt = at;
      const { link } = email;
      const expiresAt = link === undefined ? undefined : new Date(now() + link.minutes * 60_000);
      if (link !== undefined && expiresAt !== undefined) {
        store.links.push({
          id: link.id,
          userId: email.userId,
          purpose: "email_confirm",
          refType: undefined,
          refId: undefined,
          amountCents: undefined,
          expiresAt,
          usedAt: undefined,
          otpRequired: false,
          otpVerifiedAt: undefined,
        });
        store.linkHashes.set(link.id, link.tokenHash);
      }
      emails.emails.push({
        id: email.factorId,
        userId: email.userId,
        addressHash: email.addressHash,
        keyVersion: email.keyVersion,
        confirmedAt: undefined,
        removedAt: undefined,
        countsFrom: undefined,
        ...(email.added === undefined ? {} : { waitsFrom: new Date(now()) }),
        cancelledAt: undefined,
        cancelledBy: undefined,
        ...(link === undefined ? {} : { confirmLinkId: link.id }),
      });
      if (email.added !== undefined) passkeys.outbox.push(email.added);
      return Promise.resolve({ expiresAt });
    },
    findConfirm(tokenHash) {
      const link = store.links.find(
        (l) => l.purpose === "email_confirm" && store.linkHashes.get(l.id) === tokenHash,
      );
      const email = emails.emails.find(
        (e) => link !== undefined && e.confirmLinkId === link.id && e.userId === link.userId,
      );
      if (link === undefined || email === undefined) return Promise.resolve(undefined);
      return Promise.resolve({
        linkId: link.id,
        userId: link.userId,
        expiresAt: link.expiresAt,
        usedAt: link.usedAt,
        factorId: email.id,
        open:
          email.confirmedAt === undefined &&
          email.removedAt === undefined &&
          email.cancelledAt === undefined,
      });
    },
    confirm(linkId, factorId) {
      const link = store.links.find((l) => l.id === linkId && l.purpose === "email_confirm");
      if (link === undefined || link.usedAt !== undefined || link.expiresAt.getTime() <= now()) {
        return Promise.resolve("used" as const);
      }
      const email = emails.emails.find((e) => e.id === factorId && e.confirmLinkId === linkId);
      if (
        email === undefined ||
        email.confirmedAt !== undefined ||
        email.removedAt !== undefined ||
        email.cancelledAt !== undefined ||
        email.countsFrom !== undefined
      ) {
        return Promise.resolve("gone" as const);
      }
      const at = new Date(now());
      link.usedAt = at;
      email.confirmedAt = at;
      // One from the factor page keeps waiting (its 72 hours run from when it was added).
      if (email.waitsFrom === undefined) email.countsFrom = at;
      return Promise.resolve("confirmed" as const);
    },
  };
}
