/**
 * Get started "Your licence" (D-194, D-195): a document checked on the page, then sent base64 in
 * the JSON body to vendor-service `uploadDocument` (the owner, once the token carries the store) or
 * `uploadApplicationDocument` (an applicant). Pure, so the checks are tested without a page; the
 * services check everything again (the type by its bytes, the size, the store from the session).
 * No zod in the browser: the contract's own `documentTypeOf` is mirrored here and test/documents.test.ts
 * holds the two together.
 */
import type { Messages } from "./i18n";

/** packages/contracts DOCUMENT_MAX_BYTES (10 MB). */
export const DOCUMENT_MAX_BYTES = 10_000_000;

export type DocumentType = "application/pdf" | "image/jpeg" | "image/png" | "image/heic";
const TYPES: readonly string[] = ["application/pdf", "image/jpeg", "image/png", "image/heic"];

/** The file picker's filter (a hint only: the bytes decide). */
export const ACCEPT = ".pdf,.jpg,.jpeg,.png,.heic,application/pdf,image/jpeg,image/png,image/heic";

/** How many first bytes `typeOf` needs. */
export const HEAD_BYTES = 16;

const HEIF_BRANDS = new Set(["heic", "heix", "mif1"]);

/** The type a file's first bytes say it is (the contract's `documentTypeOf`), or undefined. */
export function typeOf(bytes: Uint8Array): DocumentType | undefined {
  const at = (offset: number, ...expected: number[]) =>
    expected.every((value, i) => bytes[offset + i] === value);
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (HEIF_BRANDS.has(brand)) return "image/heic";
  }
  return undefined;
}

export type FileCheck =
  | { ok: true; contentType: DocumentType }
  | { ok: false; error: "errFileEmpty" | "errFileTooBig" | "errFileType" };

/**
 * The page's check before anything is read whole or sent: 1 byte to 10 MB, and bytes that are a
 * PDF, JPEG, PNG or HEIC. A file whose browser type names another allowed type than its bytes is
 * refused too (a renamed or forged file); an empty or unknown browser type (HEIC on many phones)
 * is left to the bytes.
 */
export function checkFile(file: { size: number; type: string }, head: Uint8Array): FileCheck {
  if (file.size < 1) return { ok: false, error: "errFileEmpty" };
  if (file.size > DOCUMENT_MAX_BYTES) return { ok: false, error: "errFileTooBig" };
  const contentType = typeOf(head);
  if (contentType === undefined) return { ok: false, error: "errFileType" };
  if (TYPES.includes(file.type) && file.type !== contentType)
    return { ok: false, error: "errFileType" };
  return { ok: true, contentType };
}

/** Standard base64 with padding, in slices so a 10 MB file never overflows the call stack. */
export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const SLICE = 0x8000;
  for (let i = 0; i < bytes.length; i += SLICE) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + SLICE)));
  }
  return btoa(parts.join(""));
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** What the vendor says the file is: the chips on the page. */
export const CHOICES = ["licence", "insurance", "id", "business"] as const;
export type DocumentChoice = (typeof CHOICES)[number];

/**
 * The contract's `VendorDocumentKind` for each choice. shortcut: the contract has no kind for a
 * health or wellness licence (its licences are electrical, gas and plumbing), so it goes as
 * `other`; a `licence_health` kind is a contract change (docs/PENDING.md, D-195).
 */
const KIND: Record<DocumentChoice, string> = {
  licence: "other",
  insurance: "insurance_liability",
  id: "id",
  business: "business_reg",
};

/** The upload's input; the store (`actor`) or the account (`authUserId`) comes from the session. */
export function documentBody({
  choice,
  contentType,
  contentBase64,
  expiresAt,
  idempotencyKey,
}: {
  choice: DocumentChoice;
  contentType: DocumentType;
  contentBase64: string;
  expiresAt: string | undefined;
  idempotencyKey: string;
}): Record<string, unknown> {
  return {
    kind: KIND[choice],
    contentType,
    contentBase64,
    ...(expiresAt === undefined || expiresAt === "" ? {} : { expiresAt }),
    idempotencyKey,
  };
}

/** The vendor-service refuses an expiry already past (DOCUMENT_INVALID): said on the page first. */
export function expiryError(
  expiresAt: string | undefined,
  now: Date = new Date(),
): keyof Messages | undefined {
  if (expiresAt === undefined || expiresAt === "") return undefined;
  const today = now.toISOString().slice(0, 10);
  return expiresAt < today ? "errExpiryPast" : undefined;
}

const KINDS = [
  "id",
  "business_reg",
  "licence_electrical",
  "licence_gas",
  "licence_plumbing",
  "insurance_liability",
  "other",
] as const;
export type DocumentKind = (typeof KINDS)[number];
const STATUSES = ["pending", "approved", "rejected", "expired"] as const;
export type DocumentStatus = (typeof STATUSES)[number];

/** A file the store or the application has. Only a store's (getVendor) carry an id to download. */
export interface SentDocument {
  documentId?: string;
  kind: DocumentKind;
  status: DocumentStatus;
  expiresAt?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** `documents` from getVendor's or getApplication's answer, field by field; unreadable rows dropped. */
export function readDocuments(answer: unknown): SentDocument[] {
  if (!isRecord(answer) || !Array.isArray(answer["documents"])) return [];
  return (answer["documents"] as unknown[]).flatMap((row): SentDocument[] => {
    if (!isRecord(row)) return [];
    const { documentId, kind, status, expiresAt } = row;
    if (!KINDS.includes(kind as DocumentKind)) return [];
    if (!STATUSES.includes(status as DocumentStatus)) return [];
    return [
      {
        ...(typeof documentId === "string" ? { documentId } : {}),
        kind: kind as DocumentKind,
        status: status as DocumentStatus,
        ...(typeof expiresAt === "string" ? { expiresAt } : {}),
      },
    ];
  });
}

/** What the page says when an upload is refused. */
export function uploadErrorKey(code: string): keyof Messages {
  // The gateway checks the whole input against the contract: a file not its declared type.
  if (code === "VALIDATION_FAILED") return "errFileType";
  if (code === "DOCUMENT_INVALID") return "errDocumentInvalid";
  if (code === "RATE_LIMITED") return "errDocsQueue";
  if (code === "FORBIDDEN") return "errDocsOwner";
  return "errDocsSend";
}

/** A download's file name: never the uploaded one (none is kept), the kind and the type. */
export function downloadName(kind: DocumentKind, contentType: string): string {
  const ext =
    contentType === "application/pdf"
      ? "pdf"
      : contentType === "image/jpeg"
        ? "jpg"
        : contentType === "image/png"
          ? "png"
          : "heic";
  return `hey-dovo-${kind.replace(/_/g, "-")}.${ext}`;
}
