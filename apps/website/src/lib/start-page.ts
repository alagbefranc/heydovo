import type { Language } from "@heydovo/ui";
import type { Metadata } from "next";

import { buildEnvironment, visitorOrigin } from "../config/environment";
import { START } from "../content/pages";
import { twinsOf } from "./paths";
import { pageMetadata } from "./seo";
import {
  type Device,
  type QueryValue,
  type StartLinks,
  buildStartLinks,
  detectDevice,
  parseChannel,
  parseSrc,
} from "./start-links";

/** `/start` canonicalises to itself without the query (research.md §8.1). */
export function startMetadata(lang: Language): Metadata {
  return pageMetadata({ lang, ...START[lang].meta, twins: twinsOf("start") });
}

/** The device class from the request's own headers, for the pages laid out by device. */
export function deviceOf(requestHeaders: Headers): Device {
  return detectDevice(requestHeaders.get("user-agent"), {
    mobile: requestHeaders.get("sec-ch-ua-mobile"),
    platform: requestHeaders.get("sec-ch-ua-platform"),
  });
}

/**
 * Everything the `/start` page renders from one request: the validated tags, the device class from
 * the user agent and client hints, the links, and the address the desktop QR code opens (this page
 * on this environment's own origin, with only the validated tags).
 */
export function startView(
  lang: Language,
  query: Readonly<Record<string, QueryValue>>,
  requestHeaders: Headers,
): { links: StartLinks; qrUrl: string } {
  const src = parseSrc(query["src"]);
  const channel = parseChannel(query["ch"]);
  const device = deviceOf(requestHeaders);
  const links = buildStartLinks({ lang, device, src, channel });
  const path = lang === "fr" ? "/fr/start" : "/start";
  return { links, qrUrl: `${visitorOrigin(buildEnvironment())}${path}${links.query}` };
}
