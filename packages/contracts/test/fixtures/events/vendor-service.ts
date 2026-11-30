import type { vendorServiceEvents } from "../../../src/events/vendor-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const status = { vendorId: sample.vendorId, kind: "product", status: "approved" } as const;
const document = {
  vendorId: sample.vendorId,
  documentId: id(60),
  docKind: "licence_plumbing",
  expiresAt: "2026-12-29",
} as const;
const staff = {
  staffId: sample.staffId,
  authUserId: "11111111-1111-4111-8111-111111111111",
  role: "staff",
  active: false,
  phoneVerified: false,
} as const;

export const vendorServiceEventFixtures: EventFixtures<typeof vendorServiceEvents> = {
  "vendor.applied": {
    valid: [{ ...status, kind: "service", status: "applied" }],
    invalid: [
      { ...status, status: "submitted" },
      { ...status, vendorId: undefined },
      { ...status, kind: "both" },
    ],
  },
  "vendor.approved": {
    valid: [status],
    invalid: [
      { ...status, vendorId: "v2" },
      { ...status, status: undefined },
    ],
  },
  "vendor.status_changed": {
    valid: [
      { ...status, status: "approved", previous: "under_review" },
      { ...status, status: "closed", previous: "approved" },
    ],
    invalid: [
      { ...status, status: "approved" },
      { ...status, status: "approved", previous: "open" },
    ],
  },
  "vendor.paused": {
    valid: [
      { ...status, status: "approved", locationId: sample.locationId },
      { ...status, status: "paused" },
    ],
    invalid: [
      { ...status, locationId: "front-store" },
      { ...status, status: "stopped" },
    ],
  },
  "vendor.resumed": {
    valid: [{ ...status, locationId: sample.locationId }],
    invalid: [{ ...status, kind: undefined }, { locationId: sample.locationId }],
  },
  "vendor.updated": {
    valid: [
      { ...status, changedFields: ["hours"] },
      { ...status, changedFields: ["staff"], staff: [staff] },
    ],
    invalid: [
      { ...status, changedFields: [] },
      { ...status, changedFields: ["bank_account"] },
      { ...status, changedFields: ["staff"], staff: [{ ...staff, role: "cashier" }] },
    ],
  },
  "vendor.document_expiring": {
    valid: [
      { ...document, daysLeft: 30 },
      { ...document, daysLeft: 1 },
    ],
    invalid: [
      { ...document, daysLeft: 14 },
      { ...document, docKind: "passport", daysLeft: 7 },
      { ...document, expiresAt: undefined, daysLeft: 7 },
    ],
  },
  "vendor.document_expired": {
    valid: [
      { ...document, pausedCategories: ["plumbing"] },
      { ...document, pausedCategories: [] },
    ],
    invalid: [
      document,
      { ...document, pausedCategories: ["Plumbing Services"] },
      { ...document, documentId: undefined, pausedCategories: [] },
    ],
  },
};
