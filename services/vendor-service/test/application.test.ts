import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";

import {
  ADDRESS,
  actorOf,
  addStaff,
  applyAs,
  approvedVendor,
  key,
  meta,
  must,
  setup,
} from "./helpers";

describe("apply (D-023)", () => {
  it("creates an applied vendor with its owner, location and categories, and writes app_metadata", async () => {
    const t = setup();
    const { vendorId, ownerStaffId, authUserId } = await applyAs(t, {
      categories: ["bakery", "bakery"],
    });
    const s = t.memory.state;
    expect(must(s.vendors.get(vendorId)).status).toBe("applied");
    expect(must(s.staff.get(ownerStaffId))).toMatchObject({ role: "owner", authUserId, vendorId });
    expect(s.categories.map((c) => c.category)).toEqual(["bakery"]);
    const location = [...s.locations.values()].find((l) => l.vendorId === vendorId);
    expect(location?.point).toEqual(ADDRESS.point);
    expect(t.events("vendor.applied")).toHaveLength(1);
    expect(t.calls.membership).toEqual([
      { authUserId, vendorIds: [vendorId], vendorRole: "owner" },
    ]);
    // Written as the new store's own person, never as the system (docs/RLS_POLICIES.md).
    expect(s.insertedAs.get(vendorId)).toEqual({
      kind: "vendor",
      vendorId,
      role: "owner",
      status: "applied",
    });
  });

  it("publishes the new owner's membership (vendor.updated, staff) with the application (D-197)", async () => {
    const t = setup();
    const { vendorId, ownerStaffId, authUserId } = await applyAs(t);
    const [event, ...more] = t.events("vendor.updated");
    expect(more).toEqual([]);
    expect(event?.data).toEqual({
      vendorId,
      kind: "product",
      status: "applied",
      changedFields: ["staff"],
      staff: [
        { staffId: ownerStaffId, authUserId, role: "owner", active: true, phoneVerified: false },
      ],
    });
  });

  it("a retry answers the same and writes app_metadata again; another input is IDEMPOTENCY_KEY_REUSED", async () => {
    const t = setup();
    const authUserId = crypto.randomUUID();
    const input = {
      authUserId,
      kind: "product",
      legalName: "Ama Foods Inc.",
      displayName: "Ama Foods",
      categories: ["bakery"],
      location: { address: ADDRESS, timezone: "America/Winnipeg" },
      idempotencyKey: key("apply"),
    };
    t.control.membershipFails = true;
    await expect(t.h.apply(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.control.membershipFails = false;
    const first = (await t.h.apply(input, meta())) as { vendorId: string };
    expect(t.memory.state.vendors.size).toBe(1);
    expect(t.calls.membership).toEqual([
      { authUserId, vendorIds: [first.vendorId], vendorRole: "owner" },
    ]);
    await expect(t.h.apply({ ...input, displayName: "Other" }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("without the Supabase config it answers UNAVAILABLE before writing anything", async () => {
    const t = setup();
    const h = createHandlers({ ...t.deps, membership: undefined });
    await expect(
      h.apply(
        {
          authUserId: crypto.randomUUID(),
          kind: "product",
          legalName: "Ama Foods Inc.",
          displayName: "Ama Foods",
          categories: ["bakery"],
          location: { address: ADDRESS, timezone: "America/Winnipeg" },
          idempotencyKey: key("apply"),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.vendors.size).toBe(0);
    expect(t.memory.state.staff.size).toBe(0);
  });

  it("one open application per account; staff of another vendor apply with another account", async () => {
    const t = setup();
    const { authUserId } = await applyAs(t);
    await expect(applyAs(t, { authUserId })).rejects.toMatchObject({ code: "APPLICATION_OPEN" });
    const approved = await approvedVendor(t);
    const person = crypto.randomUUID();
    addStaff(t, approved.vendorId, "staff", [], person);
    await expect(applyAs(t, { authUserId: person })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.calls.membership.map((m) => m.authUserId)).not.toContain(person);
  });

  it("already applied: a sign-in the first try left unfinished is finished before that is said", async () => {
    const t = setup();
    const authUserId = crypto.randomUUID();
    t.control.membershipFails = true;
    await expect(applyAs(t, { authUserId })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    // Another key (the page was reloaded), and Supabase is still down: not "already applied" yet.
    await expect(applyAs(t, { authUserId })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.control.membershipFails = false;
    await expect(applyAs(t, { authUserId })).rejects.toMatchObject({ code: "APPLICATION_OPEN" });
    const [vendorId] = [...t.memory.state.vendors.keys()];
    expect(t.memory.state.vendors.size).toBe(1);
    expect(t.calls.membership).toEqual([
      { authUserId, vendorIds: [vendorId], vendorRole: "owner" },
    ]);
  });

  it("a rejected applicant may apply again", async () => {
    const t = setup();
    const { vendorId, authUserId } = await applyAs(t);
    must(t.memory.state.vendors.get(vendorId)).status = "rejected";
    await expect(applyAs(t, { authUserId })).resolves.toMatchObject({ status: "applied" });
  });

  it("replaying a rejected application's key never points app_metadata back at it", async () => {
    const t = setup();
    const authUserId = crypto.randomUUID();
    const input = {
      authUserId,
      kind: "product",
      legalName: "Ama Foods Inc.",
      displayName: "Ama Foods",
      categories: ["bakery"],
      location: { address: ADDRESS, timezone: "America/Winnipeg" },
      idempotencyKey: key("apply"),
    };
    const first = (await t.h.apply(input, meta())) as { vendorId: string };
    must(t.memory.state.vendors.get(first.vendorId)).status = "rejected";
    const second = await applyAs(t, { authUserId });
    await expect(t.h.apply(input, meta())).resolves.toMatchObject({ vendorId: first.vendorId });
    expect(t.calls.membership.at(-1)).toEqual({
      authUserId,
      vendorIds: [second.vendorId],
      vendorRole: "owner",
    });
  });

  it("refuses an unknown timezone", async () => {
    const t = setup();
    await expect(
      t.h.apply(
        {
          authUserId: crypto.randomUUID(),
          kind: "product",
          legalName: "X Inc.",
          displayName: "X",
          categories: ["bakery"],
          location: { address: ADDRESS, timezone: "Mars/Olympus" },
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.memory.state.vendors.size).toBe(0);
  });
});

describe("getApplication and uploads", () => {
  it("finds the application by the owner's auth id", async () => {
    const t = setup();
    const { vendorId, authUserId } = await applyAs(t);
    await expect(t.h.getApplication({ authUserId }, meta())).resolves.toMatchObject({
      vendorId,
      status: "applied",
      ownerPhoneVerified: false,
      payoutAccountReady: false,
      documents: [],
    });
    await expect(
      t.h.getApplication({ authUserId: crypto.randomUUID() }, meta()),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("an upload creates a pending document and a short-lived URL for its own key", async () => {
    const t = setup();
    const { vendorId, authUserId } = await applyAs(t);
    const out = (await t.h.getApplicationUploadUrl(
      {
        authUserId,
        kind: "business_reg",
        contentType: "application/pdf",
        sizeBytes: 2048,
        idempotencyKey: key(),
      },
      meta(),
    )) as { documentId: string; uploadUrl: string; expiresAt: string };
    const doc = must(t.memory.state.documents.get(out.documentId));
    expect(doc).toMatchObject({ status: "pending", vendorId, sizeBytes: 2048 });
    expect(doc.r2Key).toBe(`vendors/${vendorId}/documents/${out.documentId}`);
    expect(t.calls.signed).toEqual([
      { key: doc.r2Key, contentType: "application/pdf", sizeBytes: 2048, ttlSeconds: 600 },
    ]);
    expect(Date.parse(out.expiresAt) - t.now()).toBe(600_000);
  });

  it("validates type, size and expiry; without a signer nothing is written", async () => {
    const t = setup();
    const { authUserId } = await applyAs(t);
    const base = {
      authUserId,
      kind: "id" as const,
      contentType: "application/pdf",
      sizeBytes: 100,
      idempotencyKey: key(),
    };
    await expect(
      t.h.getApplicationUploadUrl({ ...base, contentType: "text/html" }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.getApplicationUploadUrl({ ...base, sizeBytes: 10_000_001 }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.getApplicationUploadUrl({ ...base, expiresAt: "2026-12-02" }, meta()),
    ).rejects.toMatchObject({ code: "DOCUMENT_INVALID" });
    t.control.signerMissing = true;
    await expect(t.h.getApplicationUploadUrl(base, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(t.memory.state.documents.size).toBe(0);
  });

  it("an approved vendor uploads through the portal; staff role cannot", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const input = {
      kind: "id" as const,
      contentType: "image/png",
      sizeBytes: 10,
      idempotencyKey: key(),
    };
    await expect(
      t.h.getUploadUrl({ ...input, actor: actorOf(t, v.ownerStaffId) }, meta()),
    ).resolves.toHaveProperty("documentId");
    const staff = addStaff(t, v.vendorId, "staff");
    await expect(
      t.h.getUploadUrl({ ...input, idempotencyKey: key(), actor: actorOf(t, staff) }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // The applicant routes are for open applications only.
    await expect(
      t.h.getApplicationUploadUrl(
        { ...input, authUserId: v.authUserId, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
