import type { catalogueQuotesMethods } from "@heydovo/contracts";
import { catalogueQuotesEvents } from "@heydovo/contracts";
import type { z } from "zod";

import {
  closingLock,
  emit,
  keyedWrite,
  mayWrite,
  SYSTEM,
  userActor,
  vendorActor,
  vendorEnvelopeActor,
} from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { QuoteRow, Tx } from "./store";
import { EXPIRY_LOOK, keepFailedTry, withTryLeft } from "./tries";

/**
 * Custom quotes (services/catalogue-quotes-service/CLAUDE.md): a customer asks one vendor (through
 * the agent), the vendor quotes in the portal, the customer accepts through the agent, and the
 * booking draft follows in order-booking (accepting moves no money). A quote past its validity is
 * expired by the minute job. Each step is keyed and publishes its event in the transaction of the
 * change; no event carries the description, the photos or the vendor's note. The customer sees
 * only their own requests and the vendor only its own (RLS and the reads below: another's is
 * NOT_FOUND, never FORBIDDEN, so its existence does not show).
 */

type M = typeof catalogueQuotesMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Out<K extends keyof M> = z.input<M[K]["output"]>;

const result = (q: QuoteRow): Out<"submitQuote"> => ({
  quoteId: q.id,
  status: q.status,
  vendorId: q.vendorId,
  ...(q.serviceId === undefined ? {} : { serviceId: q.serviceId }),
  amountCents: q.amountCents ?? 0,
  validUntil: (q.validUntil ?? q.createdAt).toISOString(),
});

const ids = (q: QuoteRow) => ({
  quoteId: q.id,
  userId: q.userId,
  vendorId: q.vendorId,
  ...(q.serviceId === undefined ? {} : { serviceId: q.serviceId }),
});

/**
 * A photo the customer sent: messaging-gateway's key `inbound/<message id>/<0..9>` (its
 * src/media.ts), nothing else, so an agent call cannot attach another object of the bucket. That
 * the message is this customer's is messaging-gateway's to know (shortcut: not checked here).
 */
const PHOTO_KEY = /^inbound\/[A-Za-z0-9_-]{1,128}\/\d$/;

export async function createQuoteRequest(
  deps: Deps,
  input: In<"createQuoteRequest">,
  correlationId: string,
): Promise<Out<"createQuoteRequest">> {
  if (!input.photoKeys.every((k) => PHOTO_KEY.test(k))) throw refuse("VALIDATION_FAILED");
  return keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "createQuoteRequest",
    input,
    work: async (tx) => {
      // Nothing is kept for a closed account (§22), whichever commits first (`closingLock`): a
      // request on its way as the account closed, or an old one tried again.
      await tx.lockKey(...closingLock(input.userId));
      if (await tx.userClosed(input.userId)) throw refuse("NOT_FOUND");
      const status = await tx.vendorStatus(input.vendorId);
      if (status === undefined) throw refuse("NOT_FOUND");
      if (status === "paused" || status === "closed") throw refuse("VENDOR_CLOSED");
      if (status !== "approved") throw refuse("VENDOR_NOT_APPROVED");
      if (input.serviceId !== undefined) {
        const service = await tx.service(input.serviceId);
        if (service?.vendorId !== input.vendorId) throw refuse("NOT_FOUND");
      }
      const row: QuoteRow = {
        id: uuidv7(deps.now()),
        userId: input.userId,
        vendorId: input.vendorId,
        serviceId: input.serviceId,
        description: input.description,
        photoKeys: input.photoKeys,
        status: "requested",
        createdAt: new Date(deps.now()),
      };
      await tx.insertQuote(row);
      await emit(tx, deps.now, catalogueQuotesEvents["quote.requested"], {
        data: ids(row),
        actor: { kind: "user", id: input.userId },
        correlationId,
        idempotencyKey: `quote.requested:${row.id}`,
      });
      return { quoteId: row.id, status: "requested" as const };
    },
  });
}

export async function submitQuote(
  deps: Deps,
  input: In<"submitQuote">,
  correlationId: string,
): Promise<Out<"submitQuote">> {
  mayWrite(input.actor, ["owner", "manager"]);
  if (Date.parse(input.validUntil) <= deps.now()) throw refuse("VALIDATION_FAILED");
  return keyedWrite(deps, {
    actor: vendorActor(input.actor),
    method: "submitQuote",
    input,
    work: async (tx) => {
      const q = await tx.quote(input.quoteId, true);
      // An erased request (the customer closed their account, §22) is gone for the vendor too.
      if (q?.vendorId !== input.actor.vendorId || q.erasedAt !== undefined) {
        throw refuse("NOT_FOUND");
      }
      if (q.status === "expired") throw refuse("QUOTE_EXPIRED");
      if (q.status !== "requested") throw refuse("INVALID_TRANSITION");
      const quoted: QuoteRow = {
        ...q,
        status: "quoted",
        amountCents: input.amountCents,
        validUntil: new Date(input.validUntil),
        vendorNote: input.note,
        quotedAt: new Date(deps.now()),
      };
      await tx.saveQuote(quoted);
      await emit(tx, deps.now, catalogueQuotesEvents["quote.sent"], {
        data: { ...ids(quoted), amountCents: input.amountCents, validUntil: input.validUntil },
        actor: vendorEnvelopeActor(input.actor),
        correlationId,
        idempotencyKey: `quote.sent:${q.id}`,
      });
      return result(quoted);
    },
  });
}

export async function acceptQuote(
  deps: Deps,
  input: In<"acceptQuote">,
  correlationId: string,
): Promise<Out<"acceptQuote">> {
  return keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "acceptQuote",
    input,
    work: async (tx) => {
      const q = await tx.quote(input.quoteId, true);
      if (q?.userId !== input.userId || q.erasedAt !== undefined) throw refuse("NOT_FOUND");
      if (q.status === "expired") throw refuse("QUOTE_EXPIRED");
      if (q.status !== "quoted" || q.amountCents === undefined) throw refuse("INVALID_TRANSITION");
      if (q.validUntil === undefined || q.validUntil.getTime() <= deps.now()) {
        throw refuse("QUOTE_EXPIRED");
      }
      // A vendor rejected, paused or closed since it quoted gets no booking (D-040).
      if ((await tx.vendorStatus(q.vendorId)) !== "approved") throw refuse("FORBIDDEN");
      const accepted: QuoteRow = { ...q, status: "accepted", decidedAt: new Date(deps.now()) };
      await tx.saveQuote(accepted);
      await emit(tx, deps.now, catalogueQuotesEvents["quote.accepted"], {
        data: { ...ids(accepted), amountCents: q.amountCents },
        actor: { kind: "user", id: input.userId },
        correlationId,
        idempotencyKey: `quote.accepted:${q.id}`,
      });
      return result(accepted);
    },
  });
}

/** Quotes tried in one run. */
const EXPIRY_BATCH = 100;

type ExpiryDeps = Pick<Deps, "store" | "now" | "logger">;

/**
 * Quoted, past their validity and not failed this hour, the longest past first. It looks further
 * while too few are left to try, and asks only about those it has not asked about yet.
 */
async function quotesToExpire(deps: ExpiryDeps): Promise<string[]> {
  const asked = new Set<string>();
  const due: string[] = [];
  for (let limit = EXPIRY_BATCH; ; limit *= 4) {
    const past = await deps.store.tx(
      SYSTEM,
      (tx) => tx.expiredQuotes(new Date(deps.now()), limit),
      "write",
    );
    const further = past.filter((id) => !asked.has(id));
    for (const id of further) asked.add(id);
    due.push(...(await withTryLeft(deps, "jobExpireQuote", further)));
    if (due.length >= EXPIRY_BATCH || past.length < limit || limit >= EXPIRY_LOOK) {
      return due.slice(0, EXPIRY_BATCH);
    }
  }
}

/** One quote, in a transaction of its own; false when it was decided since the list was read. */
const expireQuote = (deps: ExpiryDeps, quoteId: string, correlationId: string): Promise<boolean> =>
  deps.store.tx(
    SYSTEM,
    async (tx: Tx) => {
      const now = new Date(deps.now());
      const q = await tx.quote(quoteId, true);
      if (q?.status !== "quoted" || q.validUntil === undefined || q.validUntil >= now) return false;
      await tx.saveQuote({ ...q, status: "expired", decidedAt: now });
      await emit(tx, deps.now, catalogueQuotesEvents["quote.expired"], {
        data: {
          ...ids(q),
          ...(q.amountCents === undefined ? {} : { amountCents: q.amountCents }),
        },
        actor: { kind: "system" },
        correlationId,
        idempotencyKey: `quote.expired:${q.id}`,
      });
      return true;
    },
    "write",
  );

/**
 * Quoted and past their validity → expired, with quote.expired (the minute job); how many. One that
 * cannot be saved is named in an error by its id only and passed over: it stops no other quote, and
 * is tried once an hour (src/tries.ts). Nobody can accept it meanwhile (`acceptQuote`).
 */
export async function expireQuotes(deps: ExpiryDeps, correlationId: string): Promise<number> {
  const log = deps.logger(correlationId);
  let expired = 0;
  for (const quoteId of await quotesToExpire(deps)) {
    try {
      if (await expireQuote(deps, quoteId, correlationId)) expired += 1;
    } catch (error) {
      const errorType = error instanceof Error ? error.name : typeof error;
      log.error("quote_not_expired", { quoteId, errorType });
      await keepFailedTry(deps, "jobExpireQuote", quoteId);
    }
  }
  return expired;
}
