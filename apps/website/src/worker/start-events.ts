import {
  type Device,
  countableSrc,
  detectDevice,
  parseChannel,
  parseSrc,
} from "../lib/start-links";

/**
 * Counting `/start` opens (apps/website/CLAUDE.md "Rules": by `src` and device type, no personal
 * data, no cookies) in Workers Analytics Engine, dataset `heydovo_start_events`, through the
 * `START_EVENTS` binding.
 *
 * One data point per page view: blobs [src or "", device, language, channel or ""], double 1, and
 * the index (Analytics Engine's sampling key) the device type, one of a fixed set of four words,
 * never the free-form tag. `src` has passed parseSrc (the pattern) and countableSrc (no phone-like run of seven
 * digits); campaign tags must never carry personal data (apps/website/CLAUDE.md). No IP address,
 * no user-agent string, no country, no time beyond Analytics Engine's own timestamp: the user
 * agent is reduced to one word and dropped. A missing binding or a failed write never touches the
 * response.
 */

/** The part of Analytics Engine's binding this uses (no @cloudflare/workers-types dependency). */
export interface AnalyticsEngineDatasetLike {
  writeDataPoint(event: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
}

export interface StartEvent {
  src: string | null;
  device: Device;
  lang: "en" | "fr";
  channel: string | null;
}

const START_PATHS: Readonly<Record<string, "en" | "fr">> = { "/start": "en", "/fr/start": "fr" };

/** Crawlers and the link previews chat apps fetch when a link is shared: not a person opening it. */
// "bot" only as a crawler names itself (Googlebot/, Slackbot-, TwitterBot)): a phone model such as
// "CUBOT KINGKONG" is a person (independent review, D-098).
const BOT = /bot(?:[/\-;)]|$)|crawl|spider|linkpreview|facebookexternalhit|WhatsApp\//i;

/** A parameter as the page sees it: one value, a repeated list (dropped by the parsers) or none. */
function queryValue(params: URLSearchParams, name: string): string | string[] | undefined {
  const values = params.getAll(name);
  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values;
}

/**
 * The event to count for this request and response, or null: only a page view of `/start` or
 * `/fr/start` (GET, 200, HTML; not a Next.js router prefetch or RSC request).
 */
export function startEventFor(request: Request, response: Response): StartEvent | null {
  if (request.method !== "GET" || response.status !== 200) return null;
  const url = new URL(request.url);
  const lang = START_PATHS[url.pathname];
  if (lang === undefined) return null;
  if (request.headers.has("RSC") || request.headers.has("Next-Router-Prefetch")) return null;
  if (BOT.test(request.headers.get("User-Agent") ?? "")) return null;
  if (!(response.headers.get("Content-Type") ?? "").toLowerCase().includes("text/html")) {
    return null;
  }
  const src = countableSrc(parseSrc(queryValue(url.searchParams, "src")));
  const channel = parseChannel(queryValue(url.searchParams, "ch"));
  const device = detectDevice(request.headers.get("User-Agent"), {
    mobile: request.headers.get("Sec-CH-UA-Mobile"),
    platform: request.headers.get("Sec-CH-UA-Platform"),
  });
  return { src, device, lang, channel };
}

/** Writes the data point; never throws. Returns whether a point was written. */
export function recordStartEvent(
  dataset: AnalyticsEngineDatasetLike | undefined,
  event: StartEvent,
): boolean {
  if (dataset === undefined || typeof dataset.writeDataPoint !== "function") return false;
  try {
    dataset.writeDataPoint({
      blobs: [event.src ?? "", event.device, event.lang, event.channel ?? ""],
      doubles: [1],
      indexes: [event.device],
    });
    return true;
  } catch {
    return false;
  }
}
