import { z } from "zod";

import { VendorKind, VendorStaffRole, VendorStatus } from "../common/domain";
import { AuthUserId, IsoDate, Uuid } from "../common/primitives";
import { CategorySlug, VendorDocumentKind, VendorField } from "../rpc/vendor-service";
import { defineEvents } from "./define";

/** Only vendor-service publishes these. None carries a staff phone number or a document file. */
const producers = ["vendor-service"] as const;
const consumers = [
  "catalogue-quotes-service",
  "notification-service",
  "admin-service",
  "analytics-service",
] as const;

const status = z.object({ vendorId: Uuid, kind: VendorKind, status: VendorStatus });

/** A pause or resume: of one location (pauseLocation) or, without `locationId`, the whole vendor. */
const pause = status.extend({ locationId: Uuid.optional() });

/** A staff member as auth-security's `vendor_staff_index` needs it (§17: void open actions). */
const StaffChange = z.object({
  staffId: Uuid,
  authUserId: AuthUserId,
  role: VendorStaffRole,
  /** False when the staff member or their number was removed. */
  active: z.boolean(),
  phoneVerified: z.boolean(),
});

const document = z.object({
  vendorId: Uuid,
  documentId: Uuid,
  docKind: VendorDocumentKind,
  expiresAt: IsoDate,
});

export const vendorServiceEvents = defineEvents({
  "vendor.applied": {
    producers,
    // auth-security fills its vendor status cache from it (D-084 item 5), so a new applicant's
    // onboarding routes work; the consumer is built at step 9.
    consumers: [...consumers, "auth-security-service"],
    data: status,
    shape: "mixed",
  },
  "vendor.approved": { producers, consumers, data: status, shape: "mixed" },
  "vendor.paused": {
    producers,
    consumers,
    data: pause,
    shape: "mixed",
    note: "Who paused and through which door is on the envelope actor (`via`).",
  },
  "vendor.resumed": { producers, consumers, data: pause, shape: "mixed" },
  "vendor.status_changed": {
    producers,
    consumers: [...consumers, "auth-security-service", "order-booking-service"],
    /**
     * Every change of the vendor's review status (approved, paused, rejected, closed…), so the
     * status caches behind RLS and search follow it: catalogue search hides a vendor that is not
     * approved, the vendor inbox stops (D-040). Sent besides vendor.approved / vendor.paused.
     */
    data: status.extend({ previous: VendorStatus }),
    shape: "designed",
  },
  "vendor.updated": {
    producers,
    consumers: [...consumers, "auth-security-service"],
    data: status.extend({
      changedFields: z.array(VendorField).min(1).max(7),
      /** Present when `changedFields` has "staff". */
      staff: z.array(StaffChange).max(50).optional(),
    }),
    shape: "mixed",
    note: "Staff changes ride on vendor.updated so auth-security can sync vendor_staff_index and void open actions. [CONFIRM] whether a dedicated staff event is wanted instead.",
  },
  "vendor.document_expiring": {
    producers,
    consumers: ["notification-service", "catalogue-quotes-service"],
    data: document.extend({ daysLeft: z.union([z.literal(30), z.literal(7), z.literal(1)]) }),
    shape: "mixed",
  },
  "vendor.document_expired": {
    producers,
    consumers: ["notification-service", "catalogue-quotes-service"],
    data: document.extend({ pausedCategories: z.array(CategorySlug).max(20) }),
    shape: "mixed",
    note: "pausedCategories: the categories auto-paused because this document expired.",
  },
});
