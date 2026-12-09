import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";

import { OPS, addDocument, applyAs, key, meta, must, setup, verifyPhone } from "./helpers";
import type { T } from "./helpers";

const setStatus = (t: T, vendorId: string, status: string) =>
  t.h.setStatus({ vendorId, status, reason: "checked", actor: OPS, idempotencyKey: key() }, meta());

describe("the approval flow (setStatus)", () => {
  it("approval needs the owner's phone verified (PHONE_NOT_VERIFIED, D-023)", async () => {
    const t = setup();
    const v = await applyAs(t);
    await expect(setStatus(t, v.vendorId, "approved")).rejects.toMatchObject({
      code: "PHONE_NOT_VERIFIED",
    });
    await verifyPhone(t, v.ownerStaffId, "+12045550101");
    await expect(setStatus(t, v.vendorId, "approved")).resolves.toEqual({
      vendorId: v.vendorId,
      status: "approved",
    });
    expect(t.events("vendor.approved")).toHaveLength(1);
    expect(t.events("vendor.status_changed")[0]?.data).toMatchObject({
      previous: "applied",
      status: "approved",
    });
    expect(t.events("vendor.status_changed")[0]?.actor).toEqual({
      kind: "staff",
      id: OPS.id,
      via: "admin_portal",
    });
  });

  it("a trade needs liability insurance and its trade's licence, approved and unexpired", async () => {
    const t = setup();
    const v = await applyAs(t, { kind: "service", categories: ["plumbing"] });
    await verifyPhone(t, v.ownerStaffId, "+12045550102");
    await expect(setStatus(t, v.vendorId, "approved")).rejects.toMatchObject({
      code: "DOCUMENT_INVALID",
    });
    addDocument(t, v.vendorId, "insurance_liability", "2027-01-01");
    addDocument(t, v.vendorId, "licence_plumbing", "2026-12-02");
    await expect(setStatus(t, v.vendorId, "approved")).rejects.toMatchObject({
      code: "DOCUMENT_INVALID",
    });
    addDocument(t, v.vendorId, "licence_plumbing", "2026-12-03", "pending");
    await expect(setStatus(t, v.vendorId, "approved")).rejects.toMatchObject({
      code: "DOCUMENT_INVALID",
    });
    addDocument(t, v.vendorId, "licence_plumbing", "2026-12-03");
    await expect(setStatus(t, v.vendorId, "approved")).resolves.toMatchObject({
      status: "approved",
    });
  });

  it("only allowed transitions; pausing and resuming the whole vendor name their events", async () => {
    const t = setup();
    const v = await applyAs(t);
    await verifyPhone(t, v.ownerStaffId, "+12045550103");
    await expect(setStatus(t, v.vendorId, "paused")).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    await setStatus(t, v.vendorId, "approved");
    await setStatus(t, v.vendorId, "paused");
    await setStatus(t, v.vendorId, "approved");
    expect(t.events("vendor.paused")[0]?.data).toEqual({
      vendorId: v.vendorId,
      kind: "product",
      status: "paused",
    });
    expect(t.events("vendor.resumed")).toHaveLength(1);
    await setStatus(t, v.vendorId, "closed");
    expect(must(t.memory.state.vendors.get(v.vendorId)).closedAt).toBeInstanceOf(Date);
    await expect(setStatus(t, v.vendorId, "approved")).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    await expect(setStatus(t, uuidv7(), "approved")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("reviewDocument", () => {
  it("approves or rejects a pending document once; a rejection needs a reason", async () => {
    const t = setup();
    const v = await applyAs(t);
    const doc = addDocument(t, v.vendorId, "id", undefined, "pending");
    const review = (decision: string, reason?: string) =>
      t.h.reviewDocument(
        { documentId: doc, decision, reason, actor: OPS, idempotencyKey: key() },
        meta(),
      );
    await expect(review("rejected")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(review("approved")).resolves.toEqual({ documentId: doc, status: "approved" });
    expect(must(t.memory.state.documents.get(doc))).toMatchObject({ reviewedBy: OPS.id });
    await expect(review("rejected", "blurry")).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    expect(t.events("vendor.updated").at(-1)?.data).toMatchObject({ changedFields: ["documents"] });
  });

  it("an expired document cannot be approved; a renewed one lifts its category's pause", async () => {
    const t = setup();
    const v = await applyAs(t, { kind: "service", categories: ["plumbing", "drains"] });
    addDocument(t, v.vendorId, "insurance_liability", "2027-01-01");
    const old = addDocument(t, v.vendorId, "licence_plumbing", "2026-12-01", "pending");
    await expect(
      t.h.reviewDocument(
        { documentId: old, decision: "approved", actor: OPS, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    for (const c of t.memory.state.categories) c.pausedAt = new Date(t.now());
    const renewed = addDocument(t, v.vendorId, "licence_plumbing", "2027-06-30", "pending");
    await t.h.reviewDocument(
      { documentId: renewed, decision: "approved", actor: OPS, idempotencyKey: key() },
      meta(),
    );
    const paused = t.memory.state.categories.filter((c) => c.pausedAt !== undefined);
    expect(paused).toEqual([]);
  });
});

describe("more than 50 document rows (DOCUMENTS_SQL reads 50)", () => {
  it("an approved licence behind 50 older rows still counts: it lifts the pause and approves", async () => {
    const t = setup();
    const v = await applyAs(t, { kind: "service", categories: ["plumbing"] });
    await verifyPhone(t, v.ownerStaffId, "+12045550104");
    addDocument(t, v.vendorId, "insurance_liability", "2027-01-01");
    for (let i = 0; i < 55; i += 1) {
      t.advance(1000);
      addDocument(t, v.vendorId, "id", undefined, "pending");
    }
    t.advance(1000);
    const licence = addDocument(t, v.vendorId, "licence_plumbing", "2027-06-30", "pending");
    for (const c of t.memory.state.categories) c.pausedAt = new Date(t.now());
    await t.h.reviewDocument(
      { documentId: licence, decision: "approved", actor: OPS, idempotencyKey: key() },
      meta(),
    );
    expect(t.memory.state.categories.filter((c) => c.pausedAt !== undefined)).toEqual([]);
    await expect(setStatus(t, v.vendorId, "approved")).resolves.toMatchObject({
      status: "approved",
    });
  });
});
