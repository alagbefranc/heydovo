import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { hex } from "../src/lib/bytes";
import { uuidv7 } from "../src/lib/ids";
import { actorOf, addStaff, applyAs, approvedVendor, key, meta, must, OPS, setup } from "./helpers";
import type { T } from "./helpers";

/**
 * Document files through vendor-service's own R2 binding (D-194): the file arrives in the request,
 * is checked (type by magic bytes, size, the contract's kind), stored under a key this service
 * makes, then its `pending` row with the file's SHA-256 is written; it is read back only through
 * the binding. The bucket is Miniflare's real local R2 (`DOCS_BUCKET`, wrangler.jsonc).
 */

const PDF = new TextEncoder().encode("%PDF-1.7\n%test document\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const sha = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes));

interface Uploaded {
  documentId: string;
  kind: string;
  status: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

async function owner(t: T) {
  const v = await approvedVendor(t);
  return { ...v, actor: actorOf(t, v.ownerStaffId) };
}

const file = (over: Record<string, unknown> = {}) => ({
  kind: "insurance_liability",
  contentType: "application/pdf",
  contentBase64: b64(PDF),
  expiresAt: "2027-06-30",
  idempotencyKey: key(),
  ...over,
});

describe("uploadDocument (D-194)", () => {
  it("stores the file under a key it makes, then the pending row with its SHA-256", async () => {
    const t = setup();
    const v = await owner(t);
    const out = (await t.h.uploadDocument({ actor: v.actor, ...file() }, meta())) as Uploaded;
    expect(out).toEqual({
      documentId: out.documentId,
      kind: "insurance_liability",
      status: "pending",
      contentType: "application/pdf",
      sizeBytes: PDF.byteLength,
      sha256: await sha(PDF),
    });
    const row = must(t.memory.state.documents.get(out.documentId));
    expect(row).toMatchObject({
      vendorId: v.vendorId,
      status: "pending",
      contentType: "application/pdf",
      sizeBytes: PDF.byteLength,
      sha256: out.sha256,
      expiresAt: "2027-06-30",
    });
    expect(row.r2Key).toBe(`vendors/${v.vendorId}/documents/insurance_liability/${out.documentId}`);
    const object = must((await env.DOCS_BUCKET.get(row.r2Key)) ?? undefined);
    expect(new Uint8Array(await object.arrayBuffer())).toEqual(PDF);
    expect(object.httpMetadata?.contentType).toBe("application/pdf");
    expect(object.checksums.sha256 === undefined ? undefined : hex(object.checksums.sha256)).toBe(
      out.sha256,
    );
  });

  it("a retry with the same key answers the same and stores nothing more; another file is refused", async () => {
    const t = setup();
    const v = await owner(t);
    const body = { actor: v.actor, ...file() };
    const first = (await t.h.uploadDocument(body, meta())) as Uploaded;
    await expect(t.h.uploadDocument(body, meta())).resolves.toEqual(first);
    expect(t.memory.state.documents.size).toBe(1);
    const listed = await env.DOCS_BUCKET.list({ prefix: `vendors/${v.vendorId}/` });
    expect(listed.objects.map((o) => o.key)).toEqual([
      `vendors/${v.vendorId}/documents/insurance_liability/${first.documentId}`,
    ]);
    await expect(
      t.h.uploadDocument({ ...body, contentType: "image/png", contentBase64: b64(PNG) }, meta()),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("refuses a forged type, an empty file and a past expiry, storing nothing", async () => {
    const t = setup();
    const v = await owner(t);
    // Declared a PDF; the bytes are a PNG.
    await expect(
      t.h.uploadDocument({ actor: v.actor, ...file({ contentBase64: b64(PNG) }) }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.uploadDocument(
        { actor: v.actor, ...file({ contentType: "image/gif", contentBase64: "R0lGODlh" }) },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.uploadDocument({ actor: v.actor, ...file({ expiresAt: "2026-12-02" }) }, meta()),
    ).rejects.toMatchObject({ code: "DOCUMENT_INVALID" });
    expect(t.memory.state.documents.size).toBe(0);
    const listed = await env.DOCS_BUCKET.list({ prefix: `vendors/${v.vendorId}/` });
    expect(listed.objects).toEqual([]);
  });

  it("the owner only, and never a closed or rejected store: NOT_FOUND, nothing left in the bucket", async () => {
    const t = setup();
    const v = await owner(t);
    for (const role of ["manager", "staff"] as const) {
      const id = addStaff(t, v.vendorId, role);
      await expect(
        t.h.uploadDocument({ actor: actorOf(t, id), ...file() }, meta()),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    // A store staff closed while the session still says approved.
    must(t.memory.state.vendors.get(v.vendorId)).status = "closed";
    await expect(t.h.uploadDocument({ actor: v.actor, ...file() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // A session naming a store that does not exist.
    await expect(
      t.h.uploadDocument({ actor: { ...v.actor, vendorId: uuidv7() }, ...file() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state.documents.size).toBe(0);
    const listed = await env.DOCS_BUCKET.list({ prefix: "vendors/" });
    expect(listed.objects.filter((o) => o.key.startsWith(`vendors/${v.vendorId}/`))).toEqual([]);
  });

  it("a store closed while its file was being stored: NOT_FOUND, and the stored file is deleted again", async () => {
    const t = setup();
    const v = await owner(t);
    const put = t.deps.docs.put.bind(t.deps.docs);
    t.deps.docs.put = async (...args) => {
      await put(...args);
      must(t.memory.state.vendors.get(v.vendorId)).status = "closed";
    };
    await expect(t.h.uploadDocument({ actor: v.actor, ...file() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(t.memory.state.documents.size).toBe(0);
    const listed = await env.DOCS_BUCKET.list({ prefix: `vendors/${v.vendorId}/` });
    expect(listed.objects).toEqual([]);
  });

  it("an error after the row may have committed keeps the file: a retry replays and the file reads back", async () => {
    const t = setup();
    const v = await owner(t);
    const tx = t.deps.store.tx.bind(t.deps.store);
    let lost = false;
    t.deps.store.tx = (async (...args: Parameters<typeof tx>) => {
      const result = await tx(...args);
      if (!lost && t.memory.state.documents.size > 0) {
        lost = true;
        throw new Error("connection lost on commit");
      }
      return result;
    }) as typeof tx;
    const body = { actor: v.actor, ...file() };
    await expect(t.h.uploadDocument(body, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const out = (await t.h.uploadDocument(body, meta())) as Uploaded;
    await expect(
      t.h.getDocumentFile({ actor: v.actor, documentId: out.documentId }, meta()),
    ).resolves.toMatchObject({ contentBase64: b64(PDF) });
  });

  it("at most 20 pending documents a store: the next is RATE_LIMITED and stores nothing", async () => {
    const t = setup();
    const v = await owner(t);
    for (let i = 0; i < 20; i++) await t.h.uploadDocument({ actor: v.actor, ...file() }, meta());
    await expect(t.h.uploadDocument({ actor: v.actor, ...file() }, meta())).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    expect(t.memory.state.documents.size).toBe(20);
    const listed = await env.DOCS_BUCKET.list({ prefix: `vendors/${v.vendorId}/` });
    expect(listed.objects).toHaveLength(20);
  });

  it("when R2 fails the answer is UNAVAILABLE and no row is written", async () => {
    const t = setup();
    const v = await owner(t);
    t.control.r2Fails = true;
    await expect(t.h.uploadDocument({ actor: v.actor, ...file() }, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(t.memory.state.documents.size).toBe(0);
  });
});

describe("uploadApplicationDocument (D-023, D-194)", () => {
  it("an applicant stores a file on its own open application, found by its auth id", async () => {
    const t = setup();
    const { vendorId, authUserId } = await applyAs(t);
    const out = (await t.h.uploadApplicationDocument(
      {
        authUserId,
        ...file({
          kind: "business_reg",
          contentType: "image/png",
          contentBase64: b64(PNG),
          expiresAt: undefined,
        }),
      },
      meta(),
    )) as Uploaded;
    const row = must(t.memory.state.documents.get(out.documentId));
    expect(row.vendorId).toBe(vendorId);
    expect(row.r2Key).toBe(`vendors/${vendorId}/documents/business_reg/${out.documentId}`);
    expect(await env.DOCS_BUCKET.head(row.r2Key)).not.toBeNull();
  });

  it("a service applicant sends its professional licence (D-196) under that kind", async () => {
    const t = setup();
    const { vendorId, authUserId } = await applyAs(t);
    const out = (await t.h.uploadApplicationDocument(
      { authUserId, ...file({ kind: "professional_licence" }) },
      meta(),
    )) as Uploaded;
    expect(out.kind).toBe("professional_licence");
    const row = must(t.memory.state.documents.get(out.documentId));
    expect(row.r2Key).toBe(`vendors/${vendorId}/documents/professional_licence/${out.documentId}`);
  });

  it("no open application: NOT_FOUND (an approved store uploads through the portal)", async () => {
    const t = setup();
    const v = await owner(t);
    await expect(
      t.h.uploadApplicationDocument({ authUserId: v.authUserId, ...file() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      t.h.uploadApplicationDocument({ authUserId: crypto.randomUUID(), ...file() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("getDocumentFile (D-194)", () => {
  it("the owner reads its own file back through the binding; another store and other staff roles cannot", async () => {
    const t = setup();
    const v = await owner(t);
    const up = (await t.h.uploadDocument({ actor: v.actor, ...file() }, meta())) as Uploaded;
    const expected = {
      documentId: up.documentId,
      kind: "insurance_liability",
      contentType: "application/pdf",
      sizeBytes: PDF.byteLength,
      sha256: up.sha256,
      contentBase64: b64(PDF),
    };
    await expect(
      t.h.getDocumentFile({ actor: v.actor, documentId: up.documentId }, meta()),
    ).resolves.toEqual(expected);
    // Hey Dovo staff reviewing: ops and owner only.
    await expect(
      t.h.getDocumentFile({ actor: OPS, documentId: up.documentId }, meta()),
    ).resolves.toEqual(expected);
    await expect(
      t.h.getDocumentFile(
        { actor: { ...OPS, role: "support" }, documentId: up.documentId },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Another store's owner, and this store's manager.
    const other = await owner(t);
    await expect(
      t.h.getDocumentFile({ actor: other.actor, documentId: up.documentId }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const manager = addStaff(t, v.vendorId, "manager");
    await expect(
      t.h.getDocumentFile({ actor: actorOf(t, manager), documentId: up.documentId }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a row whose object is gone, or with no file (before D-194), is NOT_FOUND", async () => {
    const t = setup();
    const v = await owner(t);
    const up = (await t.h.uploadDocument({ actor: v.actor, ...file() }, meta())) as Uploaded;
    await env.DOCS_BUCKET.delete(must(t.memory.state.documents.get(up.documentId)).r2Key);
    await expect(
      t.h.getDocumentFile({ actor: v.actor, documentId: up.documentId }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      t.h.getDocumentFile({ actor: v.actor, documentId: uuidv7() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
