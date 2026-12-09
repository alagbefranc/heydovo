import { DOCUMENT_MAX_BYTES as CONTRACT_MAX_BYTES, documentTypeOf } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  DOCUMENT_MAX_BYTES,
  checkFile,
  documentBody,
  downloadName,
  expiryError,
  fromBase64,
  readDocuments,
  toBase64,
  typeOf,
  uploadErrorKey,
} from "../src/lib/documents";

const bytes = (...values: number[]) => new Uint8Array(values);
const PDF = bytes(0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
const HEIC = bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63);
const TEXT = new TextEncoder().encode("hello, not a pdf");

describe("typeOf: a file's type from its first bytes (as the contract's documentTypeOf)", () => {
  it("names PDF, JPEG, PNG and HEIC, and nothing else", () => {
    expect(typeOf(PDF)).toBe("application/pdf");
    expect(typeOf(JPEG)).toBe("image/jpeg");
    expect(typeOf(PNG)).toBe("image/png");
    expect(typeOf(HEIC)).toBe("image/heic");
    expect(typeOf(TEXT)).toBeUndefined();
    expect(typeOf(bytes())).toBeUndefined();
  });

  it("agrees with the contract on every sample, and on the size limit", () => {
    for (const sample of [PDF, JPEG, PNG, HEIC, TEXT, bytes(0x25, 0x50)]) {
      expect(typeOf(sample)).toBe(documentTypeOf(sample));
    }
    expect(DOCUMENT_MAX_BYTES).toBe(CONTRACT_MAX_BYTES);
  });
});

describe("checkFile: the page refuses before sending (D-194)", () => {
  it("takes a PDF, JPEG, PNG or HEIC up to 10 MB, typed by its bytes", () => {
    expect(checkFile({ size: 1000, type: "application/pdf" }, PDF)).toEqual({
      ok: true,
      contentType: "application/pdf",
    });
    // HEIC from a phone often comes with no type, or image/heif.
    expect(checkFile({ size: DOCUMENT_MAX_BYTES, type: "" }, HEIC)).toEqual({
      ok: true,
      contentType: "image/heic",
    });
  });

  it("refuses an empty file and one over 10 MB", () => {
    expect(checkFile({ size: 0, type: "application/pdf" }, PDF)).toEqual({
      ok: false,
      error: "errFileEmpty",
    });
    expect(checkFile({ size: DOCUMENT_MAX_BYTES + 1, type: "application/pdf" }, PDF)).toEqual({
      ok: false,
      error: "errFileTooBig",
    });
  });

  it("refuses a file whose bytes are no allowed type, whatever its name says", () => {
    expect(checkFile({ size: 16, type: "application/pdf" }, TEXT)).toEqual({
      ok: false,
      error: "errFileType",
    });
  });

  it("refuses a file that says one allowed type and is another (a forged file)", () => {
    expect(checkFile({ size: 10, type: "image/png" }, PDF)).toEqual({
      ok: false,
      error: "errFileType",
    });
  });
});

describe("toBase64 and fromBase64", () => {
  it("round-trips any bytes, padded as the contract asks", () => {
    for (const sample of [bytes(), bytes(1), bytes(1, 2), bytes(1, 2, 3), PNG]) {
      const text = toBase64(sample);
      expect(text.length % 4).toBe(0);
      expect(fromBase64(text)).toEqual(sample);
    }
    expect(toBase64(PDF)).toBe(Buffer.from(PDF).toString("base64"));
  });

  it("encodes a large file without overflowing the stack", () => {
    const big = new Uint8Array(3_000_001).fill(0x41);
    expect(toBase64(big)).toBe(Buffer.from(big).toString("base64"));
  });
});

describe("documentBody: the upload's input (the store or account comes from the session)", () => {
  it("has the kind, the type, the bytes, the key and the expiry when given", () => {
    expect(
      documentBody({
        choice: "licence",
        contentType: "application/pdf",
        contentBase64: "JVBERi0=",
        expiresAt: "2027-06-30",
        idempotencyKey: "doc-1",
      }),
    ).toEqual({
      kind: "professional_licence",
      contentType: "application/pdf",
      contentBase64: "JVBERi0=",
      expiresAt: "2027-06-30",
      idempotencyKey: "doc-1",
    });
  });

  it("maps each choice to the contract's kind, and leaves out an empty expiry", () => {
    const kind = (choice: "licence" | "insurance" | "id" | "business") =>
      documentBody({
        choice,
        contentType: "image/png",
        contentBase64: "iVBORw==",
        expiresAt: undefined,
        idempotencyKey: "k",
      });
    expect(kind("insurance")).toEqual({
      kind: "insurance_liability",
      contentType: "image/png",
      contentBase64: "iVBORw==",
      idempotencyKey: "k",
    });
    expect(kind("id")["kind"]).toBe("id");
    expect(kind("business")["kind"]).toBe("business_reg");
  });
});

describe("expiryError: a date already past is refused on the page", () => {
  it("takes no date, today and later; refuses yesterday", () => {
    const today = new Date("2026-12-08T15:00:00Z");
    expect(expiryError(undefined, today)).toBeUndefined();
    expect(expiryError("2026-12-08", today)).toBeUndefined();
    expect(expiryError("2027-01-01", today)).toBeUndefined();
    expect(expiryError("2026-12-07", today)).toBe("errExpiryPast");
  });
});

describe("readDocuments: the files a store or an application has", () => {
  it("reads getVendor's documents, with their id and expiry", () => {
    expect(
      readDocuments({
        documents: [
          {
            documentId: "0190a1b2-0000-7000-8000-000000000001",
            kind: "other",
            status: "pending",
            expiresAt: "2027-06-30",
          },
          { documentId: "0190a1b2-0000-7000-8000-000000000002", kind: "id", status: "approved" },
        ],
      }),
    ).toEqual([
      {
        documentId: "0190a1b2-0000-7000-8000-000000000001",
        kind: "other",
        status: "pending",
        expiresAt: "2027-06-30",
      },
      { documentId: "0190a1b2-0000-7000-8000-000000000002", kind: "id", status: "approved" },
    ]);
  });

  it("reads getApplication's documents (kind and status only), and drops what it cannot read", () => {
    expect(
      readDocuments({
        documents: [
          { kind: "insurance_liability", status: "pending" },
          { kind: "spaceship", status: "pending" },
          { kind: "id", status: "lost" },
          null,
        ],
      }),
    ).toEqual([{ kind: "insurance_liability", status: "pending" }]);
    expect(readDocuments(null)).toEqual([]);
    expect(readDocuments({ documents: "x" })).toEqual([]);
  });
});

describe("uploadErrorKey: what the page says for each refusal", () => {
  it("names the file's problem, the owner-only rule and the queue limit", () => {
    expect(uploadErrorKey("VALIDATION_FAILED")).toBe("errFileType");
    expect(uploadErrorKey("DOCUMENT_INVALID")).toBe("errDocumentInvalid");
    expect(uploadErrorKey("RATE_LIMITED")).toBe("errDocsQueue");
    expect(uploadErrorKey("FORBIDDEN")).toBe("errDocsOwner");
    expect(uploadErrorKey("NOT_FOUND")).toBe("errDocsSend");
    expect(uploadErrorKey("UNAVAILABLE")).toBe("errDocsSend");
  });
});

describe("downloadName: never the uploaded name (none is kept)", () => {
  it("is the kind and the type's extension", () => {
    expect(downloadName("insurance_liability", "application/pdf")).toBe(
      "hey-dovo-insurance-liability.pdf",
    );
    expect(downloadName("other", "image/png")).toBe("hey-dovo-other.png");
    expect(downloadName("id", "image/jpeg")).toBe("hey-dovo-id.jpg");
    expect(downloadName("id", "image/heic")).toBe("hey-dovo-id.heic");
  });
});
