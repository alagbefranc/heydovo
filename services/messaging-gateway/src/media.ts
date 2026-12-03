import type { Fetch } from "./telnyx-send";
import { TELNYX_API } from "./telnyx-send";
import type { MediaItem } from "./telnyx";

/**
 * Inbound photos into R2 (CLAUDE.md "Inbound pipeline": private, keys passed, never raw URLs).
 * Adapted from `receive-mms-webhook-nodejs` (where MMS media sit) and
 * `whatsapp-grocery-delivery-nodejs` (its download allows Telnyx hosts only, against SSRF);
 * WhatsApp's fallback by media id from Telnyx's WhatsApp guide ("Downloading Inbound Media").
 * - Only https URLs on telnyx.com, *.telnyx.com or *.telnyxcloudstorage.com are fetched, with
 *   no redirects followed (docs/SECURITY.md A01). The API key goes only to api.telnyx.com (the
 *   WhatsApp media-by-id endpoint); media hosts get no Authorization header.
 * - Photos only (JPEG, PNG, WebP, GIF), checked by the declared type and the file's first bytes;
 *   at most 5 MiB each (Telnyx's MMS limit), read as a stream and stopped past it; 10 s each.
 * - Keys are `inbound/<Telnyx message id>/<n>`: a redelivery writes the same keys again. No
 *   number, name or URL is in a key, its metadata or a log.
 * Anything refused or failed is left out (the person can send it again); the reason is logged.
 */

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const ALLOWED_HOST =
  /^(?:telnyx\.com|[a-z0-9.-]+\.telnyx\.com|[a-z0-9.-]+\.telnyxcloudstorage\.com)$/;

export interface MediaBucket {
  put(
    key: string,
    value: Uint8Array,
    options: { httpMetadata: { contentType: string } },
  ): Promise<unknown>;
}

export interface MediaDeps {
  bucket: MediaBucket;
  fetch: Fetch;
  apiKey: string;
  /** Our WhatsApp number (the media-by-id path names the receiving number). */
  ourNumber: string;
  log: { warn(message: string, fields?: Record<string, unknown>): void };
}

const baseType = (value: string | null | undefined) =>
  (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

/** The file's first bytes match the photo type it claims. */
function looksLike(type: string, bytes: Uint8Array): boolean {
  const at = (i: number) => bytes[i] ?? -1;
  switch (type) {
    case "image/jpeg":
      return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
    case "image/png":
      return at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47;
    case "image/gif":
      return at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38;
    case "image/webp":
      return (
        at(0) === 0x52 &&
        at(1) === 0x49 &&
        at(2) === 0x46 &&
        at(3) === 0x46 &&
        at(8) === 0x57 &&
        at(9) === 0x45 &&
        at(10) === 0x42 &&
        at(11) === 0x50
      );
    default:
      return false;
  }
}

/** Where to fetch an item from, or why not. */
function source(item: MediaItem, deps: MediaDeps): string | undefined {
  if (item.url !== undefined) {
    let url: URL;
    try {
      url = new URL(item.url);
    } catch {
      return undefined;
    }
    if (url.protocol !== "https:" || url.port !== "" || url.username !== "") return undefined;
    return ALLOWED_HOST.test(url.hostname) ? url.toString() : undefined;
  }
  if (item.whatsappId !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(item.whatsappId)) {
    return `${TELNYX_API}/whatsapp/media/${encodeURIComponent(deps.ourNumber)}/${item.whatsappId}`;
  }
  return undefined;
}

async function readCapped(response: Response): Promise<Uint8Array | undefined> {
  if (response.body === null) return new Uint8Array();
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_MEDIA_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function copyOne(item: MediaItem, key: string, deps: MediaDeps): Promise<string | undefined> {
  const declared = baseType(item.contentType);
  if (declared !== "" && !PHOTO_TYPES.has(declared)) return "not_a_photo";
  if ((item.size ?? 0) > MAX_MEDIA_BYTES) return "too_large";
  const url = source(item, deps);
  if (url === undefined) return "host_refused";
  let response: Response;
  try {
    const api = new URL(url).hostname === "api.telnyx.com";
    response = await deps.fetch(url, {
      headers: api ? { authorization: `Bearer ${deps.apiKey}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return "download_failed";
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return "download_failed";
  }
  const type = baseType(response.headers.get("content-type")) || declared;
  if (!PHOTO_TYPES.has(type)) {
    await response.body?.cancel().catch(() => undefined);
    return "not_a_photo";
  }
  let bytes: Uint8Array | undefined;
  try {
    bytes = await readCapped(response);
  } catch {
    return "download_failed";
  }
  if (bytes === undefined) return "too_large";
  if (!looksLike(type, bytes)) return "not_a_photo";
  await deps.bucket.put(key, bytes, { httpMetadata: { contentType: type } });
  return undefined;
}

/** Copies the photos, returning the R2 keys of those stored, in the message's order. */
export async function storeMedia(
  items: readonly MediaItem[],
  providerMessageId: string,
  deps: MediaDeps,
): Promise<string[]> {
  const results = await Promise.all(
    items.slice(0, 10).map(async (item, i) => {
      const key = `inbound/${providerMessageId}/${String(i)}`;
      const reason = await copyOne(item, key, deps).catch(() => "store_failed");
      return { key, reason };
    }),
  );
  const stored: string[] = [];
  for (const { key, reason } of results) {
    if (reason === undefined) stored.push(key);
    else deps.log.warn("media_skipped", { reason });
  }
  return stored;
}
