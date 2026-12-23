import { z } from "zod";

/**
 * The building blocks every contract uses (docs/CONTRACTS.md, "Conventions"): money in integer
 * cents (CAD), ids as UUID v7, phones in E.164, times in ISO 8601 UTC.
 * A schema given a name with `.meta({ id })` shows under that name in REVIEW.md.
 */

export const Uuid = z.uuidv7().meta({ id: "Uuid" });

export const E164 = z
  .string()
  .regex(/^\+[1-9]\d{6,14}$/, "Must be an E.164 phone number")
  .meta({ id: "E164" });

/**
 * A Supabase Auth user id (vendor staff and Hey Dovo staff sign in there). Supabase issues its own
 * UUIDs, so any UUID version is accepted here, unlike our own ids.
 */
export const AuthUserId = z.uuid().meta({ id: "AuthUserId" });

/** WhatsApp business-scoped user id: an opaque identifier, never a phone number. */
export const Bsuid = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,128}$/)
  .meta({ id: "Bsuid" });

/** UTC only: a time with an offset is rejected. */
export const IsoUtc = z.iso.datetime().meta({ id: "IsoUtc" });

/** A calendar date in the vendor's or user's local calendar, for example "2026-11-29". */
export const IsoDate = z.iso.date().meta({ id: "IsoDate" });

/** IANA timezone name, for example "America/Toronto". */
export const Timezone = z
  .string()
  .regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/)
  .max(64);

/** Any well-formed UUID; the Worker template starts a fresh one when the incoming id is not. */
export const CorrelationId = z.uuid().meta({ id: "CorrelationId" });

export const IdempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/)
  .meta({ id: "IdempotencyKey" });

export const MAX_CENTS = 1_000_000_000;
export const Cents = z.int().min(0).max(MAX_CENTS).meta({ id: "Cents" });
export const PositiveCents = z.int().min(1).max(MAX_CENTS).meta({ id: "PositiveCents" });
export const SignedCents = z.int().min(-MAX_CENTS).max(MAX_CENTS).meta({ id: "SignedCents" });
export const Bps = z.int().min(0).max(10_000).meta({ id: "Bps" });

export const Currency = z.literal("CAD");
export const Money = z
  .strictObject({ amountCents: Cents, currency: Currency })
  .meta({ id: "Money" });

export const Locale = z.enum(["en", "fr"]).meta({ id: "Locale" });

/** Bounded free text. Free text is always untrusted data (docs/SECURITY.md). */
export const text = (max: number, min = 1) => z.string().min(min).max(max);

/**
 * Reads as a web address: `://`, `www.`, or a dotted domain such as `x.evil.ca`. The rule StoreName
 * holds a store's name to (D-090), shared with a pro's notes shown to customers (D-169 L2).
 */
export const looksLikeWebAddress = (v: string): boolean =>
  /:\/\/|www\./i.test(v) || /[\p{L}\p{Nd}]\.\p{L}{2,}/u.test(v);

/**
 * Reads as a phone number inside longer text: 7 or more digits in one run, with only spaces,
 * hyphens, brackets or a leading `+` between them, or a dotted `416.555.1234`. Prices are not
 * caught (`$120.50, labour $300.00`), unlike StoreName's count of every digit, which a pro's
 * notes with prices would fail (D-169 L2).
 */
export const looksLikePhoneNumber = (v: string): boolean =>
  /\+?(?:\d[\s()-]*){7,}/.test(v) || /\d{3}\.\d{3}\.\d{4}/.test(v);

// --- Identifiers shown to people (docs/ALGORITHMS.md §16) -------------------------------------

/** Letters and digits without lookalikes: no 0/O, no 1/I/L. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Customer-facing ref: D (delivery), P (pickup) or B (booking), then 4 to 6 digits. */
export const OrderRef = z
  .string()
  .regex(/^[DPB]\d{4,6}$/)
  .meta({ id: "OrderRef" });

/** A product order's ref only: D (delivery) or P (pickup), never a booking's B (D-158 item 3). */
export const ProductOrderRef = z
  .string()
  .regex(/^[DP]\d{4,6}$/)
  .meta({ id: "ProductOrderRef" });

/** The customer's pickup code. Sensitive: sent once, in the "ready" chat message only. */
/** At least one letter and one digit, so an ordinary word ("THANKS") is never a pickup code (D-048). */
export const PickupCode = z
  .string()
  .regex(/^(?=.*[A-Z])(?=.*[2-9])[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/)
  .meta({ id: "PickupCode" });

/** The 3-character reply code for the few commands that need one by SMS (§14, §17). */
/**
 * A reply or alert code: 3 characters, at least one letter and one digit, and never digits followed
 * only by letters, so an ordinary word or a number with a unit ("YES", "THE", "5PM", "2KG") can
 * never be read as a code, or count as a wrong one (D-048). 4F9 and R2D are codes; 9CX is not.
 */
export const ActionCode = z
  .string()
  .regex(/^(?=.*[A-Z])(?=.*[2-9])(?![2-9]+[A-Z]+$)[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}$/)
  .meta({ id: "ActionCode" });

/** sha256 of the canonical summary (docs/ALGORITHMS.md §4), lower-case hex. */
export const SummaryHash = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .meta({ id: "SummaryHash" });

// --- Secrets and proofs. Never logged or stored in plain form. In an event only where the docs
// --- say so (an approval id in pin.verified and dispute.resolved), and marked sensitive there.

/** Secure-link token: 32 random bytes, base64url (docs/ALGORITHMS.md §8). */
export const LinkToken = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .meta({ id: "LinkToken" });

/** One-time approval id: 128 random bits, base64url (§8, §20). */
export const ApprovalId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22}$/)
  .meta({ id: "ApprovalId" });

/** Button token carried as `va:<token>` on WhatsApp and RCS: 128 random bits, base64url (§17). */
export const ButtonToken = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22}$/)
  .meta({ id: "ButtonToken" });

/**
 * A one-time secret of 32 random bytes, base64url, handed to one browser only: the pass of a
 * passkey check (`finishPasskeyCheck`) or of an emailed code (`finishEmailCode`), the ticket that
 * registers a passkey (`setPin` on a `setup` link), the pass of a PIN on the Vault page
 * (`verifyVaultPin`, D-156), or the result of linking Meta Muse (`verifyPin` on a `muse_link`,
 * docs/ALGORITHMS.md §24). Only its SHA-256 is kept; it lives 5 minutes (a linking result 60
 * seconds) and is used once (D-093).
 */
export const OneTimeSecret = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .meta({ id: "OneTimeSecret" });

/** A transaction PIN. Travels only from the secure page to auth-security (§7). */
export const Pin = z
  .string()
  .regex(/^\d{4,6}$/)
  .meta({ id: "Pin" });

export const OtpCode = z
  .string()
  .regex(/^\d{6}$/)
  .meta({ id: "OtpCode" });

/**
 * The keyed hash of a confirmed email address (D-081 C8, D-094 item 1): HMAC-SHA256 with
 * `EMAIL_HASH_KEY_V<n>` (versioned Worker secrets only auth-security and notification-service hold,
 * D-095 item 2; the version travels beside it as `EmailKeyVersion`) over the
 * address trimmed, Unicode NFC and lowercased, as 64 lowercase hex characters. Never the address.
 */
export const EmailAddressHash = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .meta({ id: "EmailAddressHash" });

/**
 * Which version of the email hash key (`EMAIL_HASH_KEY_V1` … `_V9`) made an `EmailAddressHash`
 * (D-095 item 2), 1 to 9 as the services' config holds them, so the key can be rotated without every
 * person confirming their email again.
 */
export const EmailKeyVersion = z.number().int().min(1).max(9).meta({ id: "EmailKeyVersion" });

/**
 * An email address as a person typed it (trimmed; auth-security hashes it after NFC and lowercasing,
 * D-094 item 1). Kept only by user-service (D-095 item 1); sensitive wherever it travels. One
 * address only: no spaces, control characters, angle brackets, quotes, commas or semicolons, so it
 * can never be read as a list or a display name in a mail header.
 */
export const EmailAddress = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@<>",;\p{Cc}]+@[^\s@<>",;\p{Cc}]+\.[^\s@<>",;\p{Cc}]+$/u)
  .meta({ id: "EmailAddress" });

/** A Supabase session JWT. Verified only by auth-security. */
export const SessionJwt = z
  .string()
  .regex(/^[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}$/)
  .max(4096)
  .meta({ id: "SessionJwt" });

// --- Places ------------------------------------------------------------------------------------

export const Province = z
  .enum(["AB", "BC", "MB", "NB", "NL", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT"])
  .meta({ id: "Province" });

export const PostalCode = z
  .string()
  .regex(
    /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] \d[ABCEGHJ-NPRSTV-Z]\d$/,
    "Must look like K1A 0B1",
  )
  .meta({ id: "PostalCode" });

export const Point = z
  .strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  })
  .meta({ id: "Point" });

export const Address = z
  .strictObject({
    line1: text(120),
    line2: text(120).optional(),
    city: text(80),
    province: Province,
    postalCode: PostalCode,
    country: z.literal("CA"),
    point: Point.optional(),
    notes: text(200).optional(),
  })
  .meta({ id: "Address" });

/** An https link. Links we send point at our own pages or a provider's checkout or tracking page. */
export const HttpsUrl = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .meta({ id: "HttpsUrl" });

/** A span of calendar days, both ends included. */
export const Period = z
  .strictObject({ from: IsoDate, to: IsoDate })
  .refine((period) => period.from <= period.to, {
    message: "from must not be after to",
    path: ["to"],
  })
  .meta({ id: "Period" });

// --- Lists -------------------------------------------------------------------------------------

export const PageRequest = z.strictObject({
  cursor: text(200).optional(),
  limit: z.int().min(1).max(100).default(25),
});

/** A page of results: `{ items, nextCursor? }`. */
export const page = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item).max(100), nextCursor: text(200).optional() });

/** The answer of a write that has nothing else to say. */
export const Ack = z.object({ ok: z.literal(true) }).meta({ id: "Ack" });

export type Uuid = z.infer<typeof Uuid>;
export type E164 = z.infer<typeof E164>;
export type IsoUtc = z.infer<typeof IsoUtc>;
export type Money = z.infer<typeof Money>;
export type Locale = z.infer<typeof Locale>;
export type Point = z.infer<typeof Point>;
export type Address = z.infer<typeof Address>;
export type Province = z.infer<typeof Province>;
