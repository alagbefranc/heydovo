import { render, TEMPLATES } from "@heydovo/contracts";

/**
 * Every limit that notices or stops a runaway, in one place. The text limits are the owner's
 * (2026-12-24: warned above 300 an hour in all or 40 an hour to one number, stopped at 200 a day to
 * one number); the model's two hourly limits are proposals [CONFIRM]. All but the last three only
 * warn the owner (src/watch.ts); the last three stop texts (src/outbound.ts). The model's own
 * budgets, which stop it, are in src/relay.ts.
 */
export const LIMITS = {
  /** Texts sent in an hour, to everyone together. */
  textsPerHour: 300,
  /** Texts sent in an hour to one number. */
  textsPerNumberPerHour: 40,
  /** Texts of every kind sent in 24 hours to one number (answers stop at 200, and so do updates). */
  textsPerNumberPerDay: 200,
  /**
   * Customer messages the model worked on in an hour (`relay_usage.turns`; one can take a few model
   * calls) [CONFIRM].
   */
  modelTurnsPerHour: 300,
  /**
   * Model spend in an hour, micro-USD: $0.50. About what one number can spend by using up its whole
   * day (200,000 tokens at Kimi-K3's $2.70 per million in), and a third of one day's share of the
   * $50 month ($1.61), so the email comes about two hours before the kill switch would [CONFIRM].
   */
  modelSpendPerHourMicroUsd: 500_000,
  /** The month's model budget, in percent: an email at each. */
  modelBudgetPercents: [80, 50],
  /** Answers sent to one number in 24 hours, on every channel together; the next is not sent. */
  repliesPerNumberPerDay: 200,
  /** Updates about an event (an order, a payment, the PIN) sent to one number in 24 hours. */
  updatesPerNumberPerDay: 200,
  /** How many safety texts (gas, fire, electrical, carbon monoxide) may still go out past that. */
  safetyTextsPastTheDay: 50,
} as const;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Keys agent-orchestrator gives the texts it sends about an event (an order, a booking, a payment,
 * a refund, the PIN), not as an answer to a message. The count's SQL uses the same prefix
 * (src/db.ts `DAY_COUNT_SQL`; a test keeps them equal).
 */
export const EVENT_KEY_PREFIX = "ao-ev-";

/** A secure link (PIN, payment, Vault, setup) on our own domain: made by code, never by the model. */
const SECURE_LINK = /(?<![\w.-])(?:[a-z0-9-]+\.)*heydovo\.com\/l\/[A-Za-z0-9_-]{20,}/i;

/** Our own words for an emergency, exactly as agent-orchestrator sends them. */
const SAFETY_TEXTS: ReadonlySet<string> = new Set(
  (["gas", "fire", "electrical", "carbon_monoxide"] as const).flatMap((hazard) =>
    (["en", "fr"] as const).map(
      (locale) => render(TEMPLATES["emergency.safety_first"], locale, { hazard }).text,
    ),
  ),
);

/** What stops a text: how many of its class the number may have had in 24 hours, itself included. */
export interface DailyLimit {
  limit: number;
  /** The class counted: updates about an event, or everything else but `high` priority. */
  updates: boolean;
}

/**
 * The daily stop this text is held to; undefined: it is never stopped. Someone can write to us with
 * a victim's number (texts can be faked), so what protects a person or money must not be lost that
 * way: answers and updates each have a limit of their own, so using up one leaves the other, and
 * `high` priority (vendor and security alerts; one-time codes have their own path, src/otp.ts) and
 * an answer with a secure link are never stopped here (their own services limit them; src/watch.ts
 * still tells the owner). An update is stopped even with a link: only a loop has 200 of them in a
 * day. The safety text gets its own room past the limit, not an open door, since anyone can write
 * "gas" again and again.
 */
export function dailyLimit(
  idempotencyKey: string,
  data: { priority: string; text: string; linkButton?: { url: string } | undefined },
): DailyLimit | undefined {
  if (data.priority === "high") return undefined;
  if (idempotencyKey.startsWith(EVENT_KEY_PREFIX)) {
    return { limit: LIMITS.updatesPerNumberPerDay, updates: true };
  }
  if (SECURE_LINK.test(data.linkButton?.url ?? "") || SECURE_LINK.test(data.text)) return undefined;
  const room = SAFETY_TEXTS.has(data.text) ? LIMITS.safetyTextsPastTheDay : 0;
  return { limit: LIMITS.repliesPerNumberPerDay + room, updates: false };
}
