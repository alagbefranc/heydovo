import { DOCUMENT_MAX_BYTES, documentTypeOf, vendorServiceEvents } from "@heydovo/contracts";
import type { DocumentContentType, Envelope, VendorProfile } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, keyedWrite } from "./deps";
import type { Deps } from "./deps";
import { hex } from "./lib/bytes";
import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { Actor, DocKind, DocumentFileRow, Point, StaffRow, Tx, VendorRow } from "./store";

/** Rules and read models every door shares (portal, applicant, staff and service callers). */

type Profile = z.input<typeof VendorProfile>;

/** A presigned upload URL lives this long (docs/SECURITY.md: short-lived). */
export const UPLOAD_TTL_SECONDS = 600;

/** An IANA timezone the runtime knows. */
export function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Each ring closed (first point equals last). */
export function validArea(area: Point[][]): boolean {
  return area.every((ring) => {
    const first = ring[0];
    const last = ring.at(-1);
    return first !== undefined && first.lat === last?.lat && first.lng === last.lng;
  });
}

/**
 * A name that reads as a link (docs/ALGORITHMS.md §23, D-128 item 3): a scheme (`://` after any
 * name, or a known scheme such as `tel:` or `mailto:`), anything starting `www.`, an IPv4 address,
 * or a bare host name whose ending after a dot is on the fixed list below, a punycode label
 * (`xn--`) or a non-Latin script, with or without a path (`bit.ly/x`, `heydovo-secure.co`,
 * `freshfood.ca`). Vendor-written text reaches the model in tool results, where the reply filter
 * allows no link, so it is refused here instead. Fullwidth forms are folded (NFKC), invisible
 * format characters dropped and the ideographic full stops read as dots first. Other endings are
 * not links (D-132 item 3), so "Mr.Sub" and "St.Viateur" pass. Every label after a dot is checked,
 * not only the last, so `evil.com.zz` is still refused.
 */
export function looksLikeLink(name: string): boolean {
  const text = name
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\u3002\uff61]/gu, ".");
  return (
    /[a-z][a-z0-9+.-]*:\/\//iu.test(text) ||
    /(?:^|[^\p{L}\p{N}])(?:https?|ftp|file|data|javascript|vbscript|tel|sms|smsto|mailto|geo|intent|market|whatsapp|sip|wss?|tg|skype):/iu.test(
      text,
    ) ||
    /(?:^|[^\p{L}\p{N}])www\./iu.test(text) ||
    /\d{1,3}(?:\.\d{1,3}){3}/u.test(text) ||
    /(?<=[\p{L}\p{N}-])\.xn--/iu.test(text) ||
    [...text.matchAll(/(?<=[\p{L}\p{N}-])\.(\p{L}{2,24})(?!\p{L})/gu)].some((m) => {
      const ending = m[1] ?? "";
      return /\P{Script=Latin}/u.test(ending) || TOP_LEVEL_DOMAINS.has(ending.toLowerCase());
    })
  );
}

/**
 * The top-level domains a bare host must end in to count as a link (D-132 item 3): the generic
 * ones, every country code and the common new ones, so `freshfood.ca` is refused while `Mr.Sub` or
 * `St.Viateur` pass. A fixed list on purpose; a rarer ending is not a link here.
 */
const TOP_LEVEL_DOMAINS = new Set(
  (
    "aero agency app bond buzz cfd cyou icu lol mov quebec sbs vip work zip art asia bank biz blog business cafe center click cloud club co com company coop deals delivery design dev digital edu email finance food fun gov grocery group help info int jobs kitchen life link live market media menu mil mobi money name net network news one online org page pay pro restaurant sale services shop site solutions space store support tech tel today top travel website world xyz " +
    // Country codes.
    "ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc sd se sg sh si sk sl sm sn so sr ss st su sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw"
  ).split(" "),
);

/** A location's address lines, as vendor-written text the model may read (§23). */
export const addressLooksLikeLink = (address: {
  line1: string;
  line2?: string | undefined;
  city: string;
}): boolean => [address.line1, address.line2 ?? "", address.city].some(looksLikeLink);

const date = (d: Date) => d.toISOString();

/** The vendor's profile as the contract gives it. Locations without a point yet are left out. */
export async function profileOf(tx: Tx, vendor: VendorRow): Promise<Profile> {
  const [categories, locations, documents] = await Promise.all([
    tx.categories(vendor.id),
    tx.locations(vendor.id),
    tx.documents(vendor.id),
  ]);
  const ids = locations.map((l) => l.id);
  const [hours, closures] = await Promise.all([tx.hours(ids), tx.closures(ids)]);
  return {
    vendorId: vendor.id,
    kind: vendor.kind,
    legalName: vendor.legalName,
    displayName: vendor.displayName,
    ...(vendor.publicPhoneE164 === undefined ? {} : { publicPhoneE164: vendor.publicPhoneE164 }),
    status: vendor.status,
    categories: categories.map((c) => c.category),
    ...(vendor.businessNumber === undefined ? {} : { businessNumber: vendor.businessNumber }),
    ...(vendor.gstHstNumber === undefined ? {} : { gstHstNumber: vendor.gstHstNumber }),
    ...(vendor.commissionBpsOverride === undefined
      ? {}
      : { commissionBpsOverride: vendor.commissionBpsOverride }),
    ...(vendor.ratingAvg === undefined ? {} : { ratingAvg: vendor.ratingAvg }),
    ratingCount: vendor.ratingCount,
    ...(vendor.acceptRate === undefined ? {} : { acceptRate: vendor.acceptRate }),
    ...(vendor.onTimeRate === undefined ? {} : { onTimeRate: vendor.onTimeRate }),
    locations: locations.flatMap((l) =>
      l.point === undefined
        ? []
        : [
            {
              locationId: l.id,
              address: {
                line1: l.line1,
                ...(l.line2 === undefined ? {} : { line2: l.line2 }),
                city: l.city,
                province: l.province as never,
                postalCode: l.postalCode,
                country: "CA" as const,
              },
              point: l.point,
              timezone: l.timezone,
              pickupEnabled: l.pickupEnabled,
              deliveryEnabled: l.deliveryEnabled,
              selfDeliveryEnabled: l.selfDeliveryEnabled,
              deliveryRadiusM: l.deliveryRadiusM,
              pickupHoldMinutes: l.pickupHoldMinutes,
              paused: l.paused,
              hours: hours
                .filter((h) => h.locationId === l.id)
                .map((h) => ({ weekday: h.weekday, opens: h.opens, closes: h.closes })),
              closures: closures
                .filter((c) => c.locationId === l.id)
                .map((c) => ({
                  startsAt: date(c.startsAt),
                  endsAt: date(c.endsAt),
                  ...(c.reason === undefined ? {} : { reason: c.reason }),
                })),
              ...(l.serviceArea === undefined ? {} : { serviceArea: l.serviceArea }),
            },
          ],
    ),
    documents: documents.map((d) => ({
      documentId: d.id,
      kind: d.kind,
      status: d.status,
      ...(d.expiresAt === undefined ? {} : { expiresAt: d.expiresAt }),
    })),
    createdAt: date(vendor.createdAt),
  };
}

/** "YYYY-MM-DD" of a moment, in UTC. */
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * A new `pending` document and its presigned PUT URL (getUploadUrl, getApplicationUploadUrl). The
 * URL is signed before anything is written, so without a signer nothing is left behind. An expiry
 * date already past is DOCUMENT_INVALID (type and size are the contract's: VALIDATION_FAILED).
 */
export async function createUpload(
  deps: Deps,
  actor: Extract<Actor, { kind: "vendor" }>,
  input: {
    kind: DocKind;
    contentType: string;
    sizeBytes: number;
    expiresAt?: string | undefined;
    idempotencyKey: string;
  },
  method: string,
): Promise<{ documentId: string; uploadUrl: string; expiresAt: string }> {
  if (input.expiresAt !== undefined && input.expiresAt < dayOf(deps.now())) {
    throw refuse("DOCUMENT_INVALID");
  }
  const documentId = uuidv7(deps.now());
  const key = `vendors/${actor.vendorId}/documents/${documentId}`;
  return keyedWrite(deps, {
    actor,
    method,
    input: { ...input, vendorId: actor.vendorId },
    vendorId: actor.vendorId,
    prepare: () =>
      deps.signer.sign({
        key,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        ttlSeconds: UPLOAD_TTL_SECONDS,
      }),
    work: async (tx, uploadUrl: string) => {
      const vendor = await tx.vendor(actor.vendorId, true);
      if (vendor === undefined || vendor.status === "closed") throw refuse("NOT_FOUND");
      await tx.insertDocument({
        id: documentId,
        vendorId: vendor.id,
        kind: input.kind,
        r2Key: key,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        expiresAt: input.expiresAt,
        status: "pending",
        createdAt: new Date(deps.now()),
      });
      return {
        documentId,
        uploadUrl,
        expiresAt: new Date(deps.now() + UPLOAD_TTL_SECONDS * 1000).toISOString(),
      };
    },
  });
}

/**
 * A document file stored through this service's R2 binding, then its `pending` row (D-194;
 * uploadDocument, uploadApplicationDocument). The contract already refused a wrong type (by the
 * first bytes) or size; the whole file is decoded and checked once more here. The key is made
 * here (`vendors/<vendor>/documents/<kind>/<new id>`), never from anything the browser named. The
 * store is checked live before anything is stored; a closed or rejected one is NOT_FOUND. Keyed
 * by the input with the file's SHA-256 in place of its bytes, so a retry with the same key and
 * file answers the first answer without storing again, and another file under that key is
 * IDEMPOTENCY_KEY_REUSED. A file stored for a write that then fails, or loses a race to a
 * concurrent retry of the same key, is deleted again.
 */
/** Files a store may have waiting for review at once (D-194). */
export const MAX_PENDING_DOCUMENTS = 20;

export async function storeUpload(
  deps: Deps,
  actor: Extract<Actor, { kind: "vendor" }>,
  input: {
    kind: DocKind;
    contentType: DocumentContentType;
    contentBase64: string;
    expiresAt?: string | undefined;
    idempotencyKey: string;
  },
  method: string,
): Promise<Uploaded> {
  if (input.expiresAt !== undefined && input.expiresAt < dayOf(deps.now())) {
    throw refuse("DOCUMENT_INVALID");
  }
  const { contentBase64, ...rest } = input;
  const bytes = Uint8Array.from(atob(contentBase64), (c) => c.charCodeAt(0));
  if (
    bytes.byteLength < 1 ||
    bytes.byteLength > DOCUMENT_MAX_BYTES ||
    documentTypeOf(bytes) !== input.contentType
  ) {
    throw refuse("VALIDATION_FAILED");
  }
  const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
  const documentId = uuidv7(deps.now());
  const key = `vendors/${actor.vendorId}/documents/${input.kind}/${documentId}`;
  const live = (vendor: VendorRow | undefined) =>
    vendor !== undefined && vendor.status !== "closed" && vendor.status !== "rejected";
  // A store keeps at most MAX_PENDING_DOCUMENTS files waiting for review, so one account cannot
  // fill the bucket or the review queue with fresh keys (RATE_LIMITED; staff review frees room).
  const roomFor = async (tx: Tx) => {
    const pending = (await tx.documents(actor.vendorId)).filter((d) => d.status === "pending");
    if (pending.length >= MAX_PENDING_DOCUMENTS) throw refuse("RATE_LIMITED");
  };
  // Set inside `prepare`, so held in an object (a plain `let` reads as always false to the types).
  const put = { stored: false };
  try {
    const answer = await keyedWrite(deps, {
      actor,
      method,
      input: { ...rest, sha256, vendorId: actor.vendorId },
      vendorId: actor.vendorId,
      prepare: async () => {
        await deps.store.tx(actor, async (tx) => {
          if (!live(await tx.vendor(actor.vendorId))) throw refuse("NOT_FOUND");
          await roomFor(tx);
        });
        await deps.docs.put(key, bytes, { contentType: input.contentType, sha256 });
        put.stored = true;
      },
      work: async (tx): Promise<Uploaded> => {
        if (!live(await tx.vendor(actor.vendorId, true))) throw refuse("NOT_FOUND");
        await roomFor(tx);
        await tx.insertUpload({
          id: documentId,
          vendorId: actor.vendorId,
          kind: input.kind,
          r2Key: key,
          contentType: input.contentType,
          sizeBytes: bytes.byteLength,
          sha256,
          expiresAt: input.expiresAt,
          status: "pending",
          createdAt: new Date(deps.now()),
        });
        return {
          documentId,
          kind: input.kind,
          status: "pending",
          contentType: input.contentType,
          sizeBytes: bytes.byteLength,
          sha256,
        };
      },
    });
    if (put.stored && answer.documentId !== documentId) await deps.docs.deleteOriginals([key]);
    return answer;
  } catch (error) {
    // Only a refusal is known to come before the row's commit. Any other error (a connection lost
    // on COMMIT) may follow it, so the file is kept: a retry replays the row that points at it, and
    // a file with no row is left for the orphan sweep (docs/PENDING.md, D-194).
    if (put.stored && error instanceof AppError) {
      await deps.docs.deleteOriginals([key]).catch(() => undefined);
    }
    throw error;
  }
}

/** What both upload methods answer (packages/contracts `uploadDocument`). */
interface Uploaded {
  documentId: string;
  kind: DocKind;
  status: "pending";
  contentType: DocumentContentType;
  sizeBytes: number;
  sha256: string;
}

/** A stored file read back through the binding (getDocumentFile), or NOT_FOUND. */
export async function readFile(deps: Deps, row: DocumentFileRow | undefined): Promise<unknown> {
  if (row === undefined) throw refuse("NOT_FOUND");
  const bytes = await deps.docs.get(row.r2Key);
  if (bytes === undefined) throw refuse("NOT_FOUND");
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return {
    documentId: row.id,
    kind: row.kind,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    contentBase64: btoa(binary),
  };
}

/** A staff member as auth-security's `vendor_staff_index` needs it (vendor.updated, §17). */
export const staffChange = (s: StaffRow, active = true) => ({
  staffId: s.id,
  authUserId: s.authUserId,
  role: s.role,
  active,
  phoneVerified: s.phoneVerifiedAt !== undefined,
});

/** `vendor.updated` for the named fields, in the transaction of the change. */
export async function emitUpdated(
  tx: Tx,
  deps: Deps,
  vendor: VendorRow,
  fields: (
    "profile" | "location" | "hours" | "closures" | "service_area" | "documents" | "staff"
  )[],
  event: {
    actor: Envelope["actor"];
    correlationId: string;
    idempotencyKey: string;
    staff?: StaffRow[];
  },
): Promise<void> {
  await emit(tx, deps.now, vendorServiceEvents["vendor.updated"], {
    data: {
      vendorId: vendor.id,
      kind: vendor.kind,
      status: vendor.status,
      changedFields: fields,
      ...(event.staff === undefined ? {} : { staff: event.staff.map((s) => staffChange(s)) }),
    },
    actor: event.actor,
    correlationId: event.correlationId,
    idempotencyKey: event.idempotencyKey,
  });
}
