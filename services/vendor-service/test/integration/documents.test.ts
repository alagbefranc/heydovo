import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { hex } from "../../src/lib/bytes";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * Document files (D-194) through this Worker's real entrypoints over RPC: `VendorPortalApi` for the
 * owner and the applicant, `AdminApi` for staff review, against a real Postgres (every migration,
 * `svc_vendor_app` under RLS) and Miniflare's real local R2 bucket bound as `DOCS_BUCKET`. The file
 * is stored under a key this service makes, its row keeps the SHA-256, and it is read back only
 * through the binding, by its own store or ops staff. No fake on either side.
 */

const setup: Integration = inject("integration");

type Stub = Record<string, ((input: unknown, meta: unknown) => Promise<unknown>) | undefined>;
const stubs = exports as unknown as Record<string, Stub>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no ${entrypoint}.${method}`);
  return await fn(input, { correlationId: uuidv7() });
}

const PDF = new TextEncoder().encode("%PDF-1.7\n%real integration\n");
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const sha = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes));
const OPS = { kind: "staff", id: uuidv7(), role: "ops", via: "admin_portal" };

interface Uploaded {
  documentId: string;
  sha256: string;
}

describe.skipIf(setup.skip !== undefined)(
  `Document files, real Worker, Postgres and R2${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;
    const actor = (vendorId: string, id: string, vendorStatus: string, role = "owner") => ({
      kind: "vendor",
      id,
      vendorId,
      role,
      locationIds: [],
      vendorStatus,
      via: "portal",
    });
    const storeOwner = actor(ids.storeVendorId, ids.storeOwnerStaffId, "approved");

    it("the owner stores a file; the row and the object agree, and the owner and ops read it back", async () => {
      const body = {
        actor: storeOwner,
        kind: "insurance_liability",
        contentType: "application/pdf",
        contentBase64: b64(PDF),
        expiresAt: "2027-06-30",
        idempotencyKey: `it-${uuidv7()}`,
      };
      const out = (await call("VendorPortalApi", "uploadDocument", body)) as Uploaded;
      expect(out).toMatchObject({
        status: "pending",
        kind: "insurance_liability",
        sizeBytes: PDF.byteLength,
        sha256: await sha(PDF),
      });
      // A retry answers the same and stores nothing more.
      expect(await call("VendorPortalApi", "uploadDocument", body)).toEqual(out);
      const key = `vendors/${ids.storeVendorId}/documents/insurance_liability/${out.documentId}`;
      const listed = await env.DOCS_BUCKET.list({ prefix: `vendors/${ids.storeVendorId}/` });
      expect(listed.objects.map((o) => o.key)).toEqual([key]);
      const object = await env.DOCS_BUCKET.get(key);
      expect(new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PDF);

      const expected = {
        documentId: out.documentId,
        kind: "insurance_liability",
        contentType: "application/pdf",
        sizeBytes: PDF.byteLength,
        sha256: out.sha256,
        contentBase64: b64(PDF),
      };
      await expect(
        call("VendorPortalApi", "getDocumentFile", {
          actor: storeOwner,
          documentId: out.documentId,
        }),
      ).resolves.toEqual(expected);
      await expect(
        call("AdminApi", "getDocumentFile", { actor: OPS, documentId: out.documentId }),
      ).resolves.toEqual(expected);
      // The profile shows it pending.
      const profile = (await call("VendorPortalApi", "getVendor", {
        vendorId: ids.storeVendorId,
      })) as { documents: { documentId: string; status: string }[] };
      expect(profile.documents).toContainEqual(
        expect.objectContaining({ documentId: out.documentId, status: "pending" }),
      );

      // Another store's owner, a store's manager and support staff never read it (RLS and code).
      const tradeOwner = actor(ids.tradeVendorId, uuidv7(), "approved");
      const manager = actor(ids.storeVendorId, ids.storeManagerStaffId, "approved", "manager");
      for (const [entrypoint, who] of [
        ["VendorPortalApi", tradeOwner],
        ["VendorPortalApi", manager],
        ["AdminApi", { ...OPS, role: "support" }],
      ] as const) {
        await expect(
          call(entrypoint, "getDocumentFile", { actor: who, documentId: out.documentId }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
    });

    it("an applicant stores a file on its own application, found by its auth id", async () => {
      const out = (await call("VendorPortalApi", "uploadApplicationDocument", {
        authUserId: ids.setupOwnerAuthUserId,
        kind: "business_reg",
        contentType: "image/jpeg",
        contentBase64: b64(JPEG),
        idempotencyKey: `it-${uuidv7()}`,
      })) as Uploaded;
      const key = `vendors/${ids.setupStoreVendorId}/documents/business_reg/${out.documentId}`;
      expect((await env.DOCS_BUCKET.head(key))?.size).toBe(JPEG.byteLength);
      const application = (await call("VendorPortalApi", "getApplication", {
        authUserId: ids.setupOwnerAuthUserId,
      })) as { documents: { kind: string; status: string }[] };
      expect(application.documents).toContainEqual({ kind: "business_reg", status: "pending" });
    });

    it("a trade sends its professional licence (D-196): stored under its kind, listed back as it", async () => {
      const out = (await call("VendorPortalApi", "uploadDocument", {
        actor: actor(ids.tradeVendorId, uuidv7(), "approved"),
        kind: "professional_licence",
        contentType: "application/pdf",
        contentBase64: b64(PDF),
        expiresAt: "2028-01-31",
        idempotencyKey: `it-${uuidv7()}`,
      })) as Uploaded;
      const key = `vendors/${ids.tradeVendorId}/documents/professional_licence/${out.documentId}`;
      expect((await env.DOCS_BUCKET.head(key))?.size).toBe(PDF.byteLength);
      const profile = (await call("VendorPortalApi", "getVendor", {
        vendorId: ids.tradeVendorId,
      })) as { documents: { documentId: string; kind: string }[] };
      expect(profile.documents).toContainEqual(
        expect.objectContaining({ documentId: out.documentId, kind: "professional_licence" }),
      );
    });

    it("a forged type, a forged store field, a rejected store and a manager are refused; nothing is stored", async () => {
      const before = (await env.DOCS_BUCKET.list({ prefix: "vendors/" })).objects.length;
      const base = {
        kind: "id",
        contentType: "application/pdf",
        contentBase64: b64(JPEG),
        idempotencyKey: `it-${uuidv7()}`,
      };
      await expect(
        call("VendorPortalApi", "uploadDocument", { actor: storeOwner, ...base }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(
        call("VendorPortalApi", "uploadDocument", {
          actor: storeOwner,
          ...base,
          contentBase64: b64(PDF),
          vendorId: ids.tradeVendorId,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(
        call("VendorPortalApi", "uploadDocument", {
          actor: actor(ids.rejectedVendorId, uuidv7(), "rejected"),
          ...base,
          contentBase64: b64(PDF),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        call("VendorPortalApi", "uploadDocument", {
          actor: actor(ids.storeVendorId, ids.storeManagerStaffId, "approved", "manager"),
          ...base,
          contentBase64: b64(PDF),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect((await env.DOCS_BUCKET.list({ prefix: "vendors/" })).objects.length).toBe(before);
    });
  },
);
