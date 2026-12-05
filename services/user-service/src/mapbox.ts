import type { Address, Locale } from "@heydovo/contracts";
import { z } from "zod";

import type { Geocoder } from "./deps";

/**
 * Geocoding with Mapbox (D-103): the Geocoding API v6, structured forward search, in permanent
 * mode (`permanent=true`: the result may be stored, which an address is), Canada only, in the
 * person's language. Plain fetch, no SDK. The token (MAPS_API_KEY, a Worker secret held by this
 * Worker only) travels in the query string, as Mapbox requires, so the URL is never logged, never
 * put in an error, and a failure is logged with a fixed reason and the status only, under the
 * request's own correlation id. The address is
 * never logged either.
 * - Only a 200 whose body parses (zod) and is at most MAX_BODY_BYTES counts (refused by its
 *   Content-Length before any read, and never read past the cap); any other status, a
 *   redirect (`redirect: "manual"`), a network error or a timeout (MAPBOX_TIMEOUT_MS, body
 *   included) throws, so addAddress answers UNAVAILABLE.
 * - A match counts only if it is an address in Canada with `exact` or `high` confidence; anything
 *   else is no match (`undefined`): addAddress answers VALIDATION_FAILED and the agent asks again.
 * - The match's own city (`context.place.name`) and province (`context.region.region_code`), when
 *   given, are answered with it for the served-area check (D-141).
 */

export const MAPBOX_URL = "https://api.mapbox.com/search/geocode/v6/forward";
export const MAPBOX_TIMEOUT_MS = 4_000;
export const MAX_BODY_BYTES = 128 * 1024;
export const MAPBOX_FAILED = "geocode_failed";

const Feature = z.looseObject({
  geometry: z.looseObject({
    type: z.literal("Point"),
    coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]),
  }),
  properties: z.looseObject({
    mapbox_id: z.string().min(1).max(500),
    feature_type: z.string().max(50),
    match_code: z.looseObject({ confidence: z.string().max(20) }).optional(),
    context: z
      .looseObject({
        country: z.looseObject({ country_code: z.string().max(5) }).optional(),
        region: z.looseObject({ region_code: z.string().max(10).nullish() }).nullish(),
        place: z.looseObject({ name: z.string().max(200).nullish() }).nullish(),
      })
      .optional(),
  }),
});
const Answer = z.looseObject({ features: z.array(Feature).max(10) });

/** The exact URL called. It holds the token: never log it. */
export function mapboxUrl(address: Address, language: Locale, token: string): string {
  const query = new URLSearchParams({
    address_line1: address.line1,
    place: address.city,
    region: address.province,
    postcode: address.postalCode,
    country: "ca",
    permanent: "true",
    autocomplete: "false",
    types: "address",
    limit: "1",
    language,
    access_token: token,
  });
  return `${MAPBOX_URL}?${query.toString()}`;
}

/** The exact request init (exported so a test builds it in the Workers runtime). */
export function mapboxInit(signal: AbortSignal): RequestInit {
  return { method: "GET", headers: { accept: "application/json" }, redirect: "manual", signal };
}

type Reason = "timeout" | "network" | "status" | "malformed";

/** Carries only a fixed reason: never the URL, the token or the address. */
export class GeocodeFailed extends Error {
  readonly reason: Reason;

  constructor(reason: Reason) {
    super(`geocoding failed: ${reason}`);
    this.reason = reason;
    this.name = "GeocodeFailed";
  }
}

export interface MapboxOptions {
  token: string;
  fetch: typeof fetch;
  timeoutMs?: number;
}

/** The body as text, refused (`undefined`) past `max` bytes without reading further. */
async function readCapped(body: ReadableStream<Uint8Array>, max: number) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function mapboxGeocoder(options: MapboxOptions): Geocoder {
  return {
    async geocode(address, language, log) {
      const signal = AbortSignal.timeout(options.timeoutMs ?? MAPBOX_TIMEOUT_MS);
      let status: number | undefined;
      try {
        let response: Response;
        try {
          response = await options.fetch(
            mapboxUrl(address, language, options.token),
            mapboxInit(signal),
          );
        } catch {
          throw new GeocodeFailed(signal.aborted ? "timeout" : "network");
        }
        status = response.status;
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new GeocodeFailed("status");
        }
        if (Number(response.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          throw new GeocodeFailed("malformed");
        }
        let text: string | undefined;
        try {
          text =
            response.body === null
              ? ""
              : await readCapped(response.body as ReadableStream<Uint8Array>, MAX_BODY_BYTES);
        } catch {
          throw new GeocodeFailed(signal.aborted ? "timeout" : "network");
        }
        if (text === undefined) throw new GeocodeFailed("malformed");
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          throw new GeocodeFailed("malformed");
        }
        const parsed = Answer.safeParse(body);
        if (!parsed.success) throw new GeocodeFailed("malformed");
        const match = parsed.data.features[0];
        const confidence = match?.properties.match_code?.confidence;
        if (
          match?.properties.feature_type !== "address" ||
          match.properties.context?.country?.country_code.toUpperCase() !== "CA" ||
          (confidence !== "exact" && confidence !== "high")
        ) {
          return undefined;
        }
        const [lng, lat] = match.geometry.coordinates;
        const city = match.properties.context.place?.name ?? undefined;
        const province = match.properties.context.region?.region_code ?? undefined;
        return {
          point: { lat, lng },
          placeId: match.properties.mapbox_id,
          ...(city === undefined ? {} : { city }),
          ...(province === undefined ? {} : { province }),
        };
      } catch (error) {
        const reason = error instanceof GeocodeFailed ? error.reason : "malformed";
        log.error(MAPBOX_FAILED, { reason, status });
        throw error instanceof GeocodeFailed ? error : new GeocodeFailed(reason);
      }
    },
  };
}
