import type { Language } from "@heydovo/ui";

import { DOVO_PHONE, RCS_AGENT, WHATSAPP_NUMBER } from "../config/site";

/**
 * `/start?src=…&ch=…` (apps/website/CLAUDE.md "Routes" and "Rules"; services/messaging-gateway
 * CLAUDE.md "Entry links"). Everything here is pure and unit-tested:
 *
 * - `src` is a short tag kept only when it matches `^[a-z0-9_-]{1,40}$` (messaging-gateway's
 *   "Entry links" contract); anything else is dropped, never repaired (no lower-casing, trimming or
 *   decoding beyond the URL's own). Campaign tags name a placement ("poster-12", "shop-mama"),
 *   never a person: they reach the first message and the counts. The counts leave out a tag that
 *   looks like a phone number (`countableSrc`); the first message keeps every valid tag.
 * - `ch` is `rcs`, `sms` or `wa`; anything else is ignored and the device decides.
 * - Every link is built from config alone (Dovo's number, RCS agent and WhatsApp number). Nothing
 *   from the query string becomes a URL, a host or a redirect: the tag only reaches the pre-filled
 *   message, in the one fixed shape `(ref <src>)` that messaging-gateway strips and records.
 */

export const SRC_PATTERN = /^[a-z0-9_-]{1,40}$/;

/** Seven digits or more in a row look like a phone number: such a tag is not counted. */
const PHONE_LIKE = /\d{7,}/;

export const CHANNELS = ["rcs", "sms", "wa"] as const;
export type Channel = (typeof CHANNELS)[number];

/** The device class `/start` lays out for, and the only thing counted about the visitor. */
export const DEVICES = ["ios", "android", "phone", "desktop"] as const;
export type Device = (typeof DEVICES)[number];

/** A query value as Next.js hands it over: absent, one value or a repeated parameter. */
export type QueryValue = string | readonly string[] | undefined;

/** The `src` tag, or null. A repeated parameter is ambiguous and dropped. */
export function parseSrc(value: QueryValue): string | null {
  if (typeof value !== "string") return null;
  return SRC_PATTERN.test(value) ? value : null;
}

/**
 * The tag as the `/start` counts may store it: a valid tag, unless it has a run of seven or more
 * digits (it could be a phone number), which is counted as no tag (D-068, a reading). The first
 * message is not affected: messaging-gateway records the tag itself.
 */
export function countableSrc(src: string | null): string | null {
  return src !== null && !PHONE_LIKE.test(src) ? src : null;
}

/** The requested channel, or null (then the device decides). */
export function parseChannel(value: QueryValue): Channel | null {
  if (typeof value !== "string") return null;
  return (CHANNELS as readonly string[]).includes(value) ? (value as Channel) : null;
}

/**
 * The device class from the request's user agent and, where the browser sends them, its
 * low-entropy client hints (`Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`, sent by Chromium by default).
 * Nothing about the visitor is kept beyond this one word.
 */
export function detectDevice(
  userAgent: string | null,
  hints: { mobile?: string | null; platform?: string | null } = {},
): Device {
  const ua = userAgent ?? "";
  const platform = (hints.platform ?? "").replaceAll('"', "").toLowerCase();
  if (/\b(iPhone|iPod|iPad)\b/.test(ua) || platform === "ios") return "ios";
  if (/\bAndroid\b/i.test(ua) || platform === "android") return "android";
  if (hints.mobile === "?1" || /Mobi|Windows Phone|BlackBerry|Opera Mini|KAIOS/i.test(ua)) {
    return "phone";
  }
  return "desktop";
}

/** The pre-filled first message. The tag, when there is one, ends it in the one fixed shape. */
export function startMessage(lang: Language, src: string | null): string {
  const greeting = lang === "fr" ? "Bonjour Dovo" : "Hi Dovo";
  if (src === null) return greeting;
  if (!SRC_PATTERN.test(src)) throw new Error("startMessage: src must already be validated");
  return `${greeting} (ref ${src})`;
}

/** E.164 from config, checked again here so a typo in config can never make an odd link. */
function e164(value: string): string {
  if (!/^\+[1-9]\d{6,14}$/.test(value)) throw new Error(`Not an E.164 number: ${value}`);
  return value;
}

/**
 * `sms:` for the device's Messages app. iOS reads the body after `&` (`sms:+1555…&body=`), Android
 * and RFC 5724 after `?` (`sms:+1555…?body=`); each ignores the other's form.
 */
export function smsHref(device: Device, body: string): string {
  const separator = device === "ios" ? "&" : "?";
  return `sms:${e164(DOVO_PHONE.e164)}${separator}body=${encodeURIComponent(body)}`;
}

/**
 * Google RCS Business Messaging deep link (Android Messages): `sms:+<number>?service_id=<agent>&body=…`.
 * The number is the fallback the format carries: where RCS is unavailable the same message goes to
 * Dovo's number by SMS.
 */
export function rcsHref(body: string): string {
  if (!/^[A-Za-z0-9_.-]+@rbm\.goog$/.test(RCS_AGENT.id)) {
    throw new Error(`Not an RBM agent id: ${RCS_AGENT.id}`);
  }
  return `sms:${e164(DOVO_PHONE.e164)}?service_id=${encodeURIComponent(RCS_AGENT.id)}&body=${encodeURIComponent(body)}`;
}

/** WhatsApp's click-to-chat link: the number's digits only, then the pre-filled text. */
export function whatsappHref(body: string): string {
  const digits = e164(WHATSAPP_NUMBER.e164).slice(1);
  return `https://wa.me/${digits}?text=${encodeURIComponent(body)}`;
}

export function telHref(): string {
  return `tel:${e164(DOVO_PHONE.e164)}`;
}

/** Which link the "Open Messages" button carries. */
export type MessagesKind = "rcs" | "sms";

/**
 * RCS when asked for (`ch=rcs`) or on Android; plain `sms:` when asked for (`ch=sms`), on iOS and on
 * other phones. iOS always gets plain `sms:`: Google's RCS agent link is an Android format, and the
 * plain link reaches the same number [CONFIRM with Telnyx at step 8 whether iOS has an agent link].
 */
export function messagesKind(device: Device, channel: Channel | null): MessagesKind {
  if (device === "ios") return "sms";
  if (channel === "sms") return "sms";
  if (channel === "rcs") return "rcs";
  return device === "android" ? "rcs" : "sms";
}

export interface StartLinks {
  device: Device;
  src: string | null;
  channel: Channel | null;
  /** The pre-filled first message. */
  message: string;
  messages: { kind: MessagesKind; href: string };
  whatsapp: string;
  tel: string;
  /** The order of the two phone buttons: the first is the lime main action. */
  order: readonly ["messages", "whatsapp"] | readonly ["whatsapp", "messages"];
  /** This page with only the validated tags, for the language switch and the QR code. */
  query: string;
}

/** The query string carrying only what passed validation (`?src=…&ch=…`, or ""). */
export function cleanQuery(src: string | null, channel: Channel | null): string {
  const params = new URLSearchParams();
  if (src !== null) params.set("src", src);
  if (channel !== null) params.set("ch", channel);
  const query = params.toString();
  return query === "" ? "" : `?${query}`;
}

export function buildStartLinks(input: {
  lang: Language;
  device: Device;
  src: string | null;
  channel: Channel | null;
}): StartLinks {
  const { lang, device, src, channel } = input;
  const message = startMessage(lang, src);
  const kind = messagesKind(device, channel);
  return {
    device,
    src,
    channel,
    message,
    messages: { kind, href: kind === "rcs" ? rcsHref(message) : smsHref(device, message) },
    whatsapp: whatsappHref(message),
    tel: telHref(),
    order: channel === "wa" ? ["whatsapp", "messages"] : ["messages", "whatsapp"],
    query: cleanQuery(src, channel),
  };
}
