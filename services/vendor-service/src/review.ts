import { vendorServiceEvents } from "@heydovo/contracts";
import type { StaffActor, VendorStatus } from "@heydovo/contracts";

import { emit, keyedWrite } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import { dayOf, emitUpdated, looksLikeLink, readFile } from "./shared";
import type { Actor, Tx, VendorRow } from "./store";

/**
 * Hey Dovo staff decisions through admin-service (`reviewDocument`, `setStatus`), with the
 * verified staff actor. RLS lets ops and owner staff read and decide (docs/RLS_POLICIES.md); the
 * admin portal checks who may call them, and these refuse nothing by role themselves.
 */

const asDb = (actor: StaffActor): Actor => ({ kind: "staff", staffRole: actor.role });
const envelopeActor = (actor: StaffActor) => ({
  kind: "staff" as const,
  id: actor.id,
  via: "admin_portal" as const,
});
const eventKey = (deps: Deps) => `evt:${uuidv7(deps.now())}`;

const TRANSITIONS: Record<VendorStatus, readonly VendorStatus[]> = {
  applied: ["under_review", "approved", "rejected"],
  under_review: ["approved", "rejected"],
  approved: ["paused", "closed"],
  paused: ["approved", "closed"],
  rejected: [],
  closed: [],
};

/** The vendor's categories whose required documents are all approved and unexpired today. */
async function coveredCategories(tx: Tx, vendor: VendorRow, today: string) {
  const [required, documents, categories] = await Promise.all([
    tx.requiredDocuments(vendor.kind),
    tx.validDocuments(vendor.id, today),
    tx.categories(vendor.id),
  ]);
  const has = (kind: string) => documents.some((d) => d.kind === kind);
  return categories.map((c) => ({
    ...c,
    covered: required
      .filter((r) => r.category === undefined || r.category === c.category)
      .every((r) => has(r.docKind)),
  }));
}

/**
 * A document's file for staff review (D-194), read back through the binding. Only ops and owner
 * staff (as RLS allows them the row); any other role is NOT_FOUND.
 */
export async function getStaffDocumentFile(
  deps: Deps,
  input: { actor: StaffActor; documentId: string },
): Promise<unknown> {
  if (input.actor.role !== "ops" && input.actor.role !== "owner") throw refuse("NOT_FOUND");
  return readFile(
    deps,
    await deps.store.tx(asDb(input.actor), (tx) => tx.documentFile(input.documentId)),
  );
}

export async function reviewDocument(
  deps: Deps,
  input: {
    documentId: string;
    decision: "approved" | "rejected";
    reason?: string | undefined;
    actor: StaffActor;
    idempotencyKey: string;
  },
  correlationId: string,
): Promise<unknown> {
  return keyedWrite(deps, {
    actor: asDb(input.actor),
    method: "reviewDocument",
    input,
    vendorId: undefined,
    work: async (tx) => {
      const doc = await tx.document(input.documentId, true);
      if (doc === undefined) throw refuse("NOT_FOUND");
      const vendor = await tx.vendor(doc.vendorId, true);
      if (vendor === undefined) throw refuse("NOT_FOUND");
      const today = dayOf(deps.now());
      if (doc.status !== "pending") throw refuse("INVALID_TRANSITION");
      if (input.decision === "approved" && doc.expiresAt !== undefined && doc.expiresAt < today) {
        throw refuse("INVALID_TRANSITION");
      }
      doc.status = input.decision;
      doc.reason = input.reason;
      doc.reviewedBy = input.actor.id;
      doc.reviewedAt = new Date(deps.now());
      await tx.saveDocument(doc);
      if (input.decision === "approved") {
        // A renewed document lifts the pause its expired one set.
        const lift = (await coveredCategories(tx, vendor, today))
          .filter((c) => c.pausedAt !== undefined && c.covered)
          .map((c) => c.category);
        if (lift.length > 0) await tx.setCategoriesPaused(vendor.id, lift, undefined);
      }
      await emitUpdated(tx, deps, vendor, ["documents"], {
        actor: envelopeActor(input.actor),
        correlationId,
        idempotencyKey: eventKey(deps),
      });
      return { documentId: doc.id, status: doc.status };
    },
  });
}

/**
 * The vendor's review status. Approval needs the owner's phone verified by OTP
 * (PHONE_NOT_VERIFIED, D-023) and, for every category, the documents it requires approved and
 * unexpired (DOCUMENT_INVALID; trades: liability insurance and the trade's licence), and a display
 * name that does not read as a link (VALIDATION_FAILED, D-128 item 3).
 */
export async function setStatus(
  deps: Deps,
  input: {
    vendorId: string;
    status: "under_review" | "approved" | "paused" | "rejected" | "closed";
    reason: string;
    actor: StaffActor;
    idempotencyKey: string;
  },
  correlationId: string,
): Promise<unknown> {
  return keyedWrite(deps, {
    actor: asDb(input.actor),
    method: "setStatus",
    input,
    vendorId: input.vendorId,
    work: async (tx) => {
      const vendor = await tx.vendor(input.vendorId, true);
      if (vendor === undefined) throw refuse("NOT_FOUND");
      const previous = vendor.status;
      if (!TRANSITIONS[previous].includes(input.status)) throw refuse("INVALID_TRANSITION");
      if (input.status === "approved") {
        // A store name that reads as a link is refused at review (D-128 item 3, §23).
        if (looksLikeLink(vendor.displayName)) throw refuse("VALIDATION_FAILED");
        const owner = (await tx.staff(vendor.id)).find((s) => s.role === "owner");
        if (owner?.phoneVerifiedAt === undefined) throw refuse("PHONE_NOT_VERIFIED");
        const categories = await coveredCategories(tx, vendor, dayOf(deps.now()));
        if (categories.length === 0 || categories.some((c) => !c.covered)) {
          throw refuse("DOCUMENT_INVALID");
        }
      }
      vendor.status = input.status;
      vendor.statusReason = input.reason;
      vendor.closedAt = input.status === "closed" ? new Date(deps.now()) : undefined;
      await tx.saveVendor(vendor);
      const base = { vendorId: vendor.id, kind: vendor.kind, status: vendor.status };
      const event = {
        actor: envelopeActor(input.actor),
        correlationId,
      };
      await emit(tx, deps.now, vendorServiceEvents["vendor.status_changed"], {
        ...event,
        data: { ...base, previous },
        idempotencyKey: eventKey(deps),
      });
      const named =
        input.status === "approved"
          ? previous === "paused"
            ? "vendor.resumed"
            : "vendor.approved"
          : input.status === "paused"
            ? "vendor.paused"
            : undefined;
      if (named !== undefined) {
        await emit(tx, deps.now, vendorServiceEvents[named], {
          ...event,
          data: base,
          idempotencyKey: eventKey(deps),
        });
      }
      return { vendorId: vendor.id, status: vendor.status };
    },
  });
}
