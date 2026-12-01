/**
 * One legal document's text in one language (research.md §5.3: the version and dates come from
 * one value per document, never from text typed into the page).
 *
 * Only approved text is ever committed (the owner, 2026-12-01: the drafts and the lawyer's open
 * questions stay out of this public repository). Until it arrives a document is `PENDING`: its
 * page shows the layout, the title, "Under legal review" and the not-in-effect banner, and the
 * launch gate refuses a production build (src/content/legal/index.ts, `legalTextProblems`).
 */
export interface LegalText {
  /** The document's name (the page's h1). */
  title: string;
  /**
   * `PENDING_VERSION` until the lawyer approves a text; then the version user-service records in
   * `consents` (contracts: `recordConsent.version`, at most 20 characters, e.g. "2027-01-15").
   */
  version: string;
  /** The date the version takes effect (YYYY-MM-DD); null until approved. */
  effectiveDate: string | null;
  /** The date this text last changed (YYYY-MM-DD); null while pending. */
  lastUpdated: string | null;
  /** The approved text, in the Markdown subset src/lib/legal-markdown.ts reads; "" while pending. */
  body: string;
  /** Earlier approved versions, newest first; the page lists them only when there are some. */
  earlierVersions?: readonly { version: string; effectiveDate: string }[];
}

export const PENDING_VERSION = "pending";

/** A document whose approved text has not arrived (title only). */
export function pending(title: string): LegalText {
  return { title, version: PENDING_VERSION, effectiveDate: null, lastUpdated: null, body: "" };
}

/** Versions that never count as approved. */
const NOT_APPROVED = new Set(["", "draft", PENDING_VERSION]);

/** A draft's bracketed open points (the OWNER, LAWYER and ACCOUNTANT marks, alone or combined). */
export const OPEN_POINT = /\[(?:OWNER|LAWYER|ACCOUNTANT)\b/;

/**
 * Why a text may not be published in production, or [] when it may: an approved text has a
 * body, an effective date, a version that is neither "draft" nor "pending" and fits `consents`
 * (20 characters), and no open point left in it.
 */
export function legalTextProblems(text: LegalText | null): string[] {
  if (text === null) return ["no text"];
  const problems: string[] = [];
  if (text.body.trim() === "") problems.push("no approved text");
  if (text.effectiveDate === null || !/^\d{4}-\d{2}-\d{2}$/.test(text.effectiveDate)) {
    problems.push("no effective date");
  }
  const version = text.version.trim();
  if (NOT_APPROVED.has(version.toLowerCase())) problems.push(`version is "${version}"`);
  else if (version.length > 20) problems.push("version longer than 20 characters");
  if (OPEN_POINT.test(text.body)) problems.push("open points from a draft left in");
  return problems;
}

export function isApproved(text: LegalText | null): boolean {
  return legalTextProblems(text).length === 0;
}
