import { AGENT_TOOLS, CategorySlug, toOpenAiFunction } from "@heydovo/contracts";
import { normalize, RpcError, SUMMARY_TTL_MS } from "@heydovo/sdk";
import type { IncomingMessage } from "@heydovo/sdk";

import { checkConsent } from "./consent";
import type { Logger } from "./lib/logger";
import { uuidv7 } from "./lib/ids";
import { fromTemplate } from "./messages";
import { expiresMinutes, linkUsable, withUrlDigest } from "./notices";
import { scrub } from "./prompt";
import type { Outgoing } from "./messages";
import type { Services } from "./services";
import { handleFor, idFor, keepPrice } from "./state";
import type { ConversationState, PendingSummary } from "./state";
import type { RelayTool, UserProfile } from "./types";
import { vaultLinkRefusal } from "./vault";

/**
 * The tool registry (this folder's CLAUDE.md, "Flow per inbound message" step 5). Each entry: the
 * contract (packages/contracts `AGENT_TOOLS`: schema, target RPC, guard), the handle mapping and the
 * runner. In order, for every call the model proposes:
 * 1. the arguments are parsed as JSON; handles are mapped back to ids (an unknown handle stops it);
 * 2. they are parsed again with the contract's zod schema;
 * 3. the guard runs in code; the model never decides it;
 * 4. the runner calls the service and answers the model with handles, never an id or a link.
 * Phase 1 exposes only these tools (services/agent-orchestrator/PLAN-step16.md: the others wait for
 * a contract or a binding).
 */
export const PHASE1_TOOLS = [
  "save_onboarding_field",
  "send_setup_link",
  "show_vault",
  "search_products",
  "search_services",
  "get_delivery_quote",
  "create_order_draft",
  "create_booking_draft",
  "track",
  "cancel",
  "confirm_order",
  "confirm_booking",
  "handoff_to_human",
] as const;
export type Phase1Tool = (typeof PHASE1_TOOLS)[number];

/** The tools that book a trade: hidden and refused while bookings are off (D-177). */
const BOOKING_TOOLS: readonly string[] = ["search_services", "create_booking_draft"];

export const relayTools = (bookings = true): RelayTool[] =>
  PHASE1_TOOLS.filter((name) => bookings || !BOOKING_TOOLS.includes(name)).map((name) => ({
    type: "function",
    function: toOpenAiFunction(AGENT_TOOLS[name]),
  }));

export interface ToolContext {
  state: ConversationState;
  services: Services;
  now: number;
  correlationId: string;
  /** Idempotency keys for this turn's writes start with it (from the inbound message id). */
  keyBase: string;
  /** BOOKINGS_ENABLED is "true" (D-177); off, the trade tools answer unknown_tool. */
  bookings: boolean;
  /** The customer's own latest message: the only thing the consent check reads. */
  message: IncomingMessage;
  classify: (summaryText: string, customerMessage: string) => Promise<unknown>;
  /** The sender's account; undefined when it is unknown or user-service cannot be reached. */
  profile: () => Promise<UserProfile | undefined>;
  outgoing: Outgoing[];
  /** Orders and bookings of this customer learned this turn (agent.routes, for status updates). */
  routes: RouteNote[];
  log: Logger;
}

export interface RouteNote {
  refId: string;
  refType: "order" | "booking";
  ref: string;
}

export interface ToolResult {
  /** What the model is told: handles and plain facts only. */
  result: Record<string, unknown>;
  /** Our code sent a template (a link): the turn ends without more model text. */
  endTurn?: boolean;
  /** A handoff to a person was started (handoff.requested is written with the turn's log). */
  handoff?: { userId: string; reason: "user_asked" | "clarification_failed" | "frustration" };
}

const fail = (error: string, facts: Record<string, unknown> = {}): ToolResult => ({
  result: { ok: false, error, ...facts },
});

/**
 * Handles in the model's arguments → ids, per tool (`items[].productId`: in each element). A null
 * stays null (the contract says where null is allowed); a field it does not know stays as written.
 */
const HANDLE_FIELDS: Partial<Record<Phase1Tool, Record<string, string>>> = {
  confirm_order: { draftId: "draft" },
  confirm_booking: { draftId: "draft" },
  get_delivery_quote: { locationId: "location", addressId: "address", "items[].productId": "item" },
  create_booking_draft: {
    vendorId: "pro",
    serviceId: "service",
    addressId: "address",
    // No trade quote reaches the model yet: any value other than null is refused.
    quoteId: "tradequote",
  },
  create_order_draft: {
    vendorId: "store",
    addressId: "address",
    deliveryQuoteId: "quote",
    "items[].productId": "item",
  },
};

function mapHandles(
  name: Phase1Tool,
  args: Record<string, unknown>,
  state: ConversationState,
): Record<string, unknown> | undefined {
  const one = (value: unknown, prefix: string) =>
    value === null ? null : idFor(state, prefix, value);
  const out = { ...args };
  for (const [field, prefix] of Object.entries(HANDLE_FIELDS[name] ?? {})) {
    const [list, inner] = field.split("[].");
    if (inner !== undefined && list !== undefined) {
      const items = args[list];
      if (!Array.isArray(items)) continue;
      const mapped: Record<string, unknown>[] = [];
      for (const item of items as unknown[]) {
        if (item === null || typeof item !== "object") return undefined;
        const id = one((item as Record<string, unknown>)[inner], prefix);
        if (id === undefined) return undefined;
        mapped.push({ ...item, [inner]: id });
      }
      out[list] = mapped;
      continue;
    }
    const id = one(args[field], prefix);
    if (id === undefined) return undefined;
    out[field] = id;
  }
  return out;
}

const isTool = (name: string): name is Phase1Tool =>
  (PHASE1_TOOLS as readonly string[]).includes(name);

/**
 * People type "r3v0a6" or "R3V-0A6"; the contract takes "R3V 0A6". Only spacing, dashes and case
 * change here; the contract's pattern still decides whether it is a postal code. An empty unit
 * line or note means none (the contract takes null, not "").
 */
function tidyAddress(args: Record<string, unknown>): void {
  const address = args["address"];
  if (address === null || typeof address !== "object" || Array.isArray(address)) return;
  const fields = address as Record<string, unknown>;
  for (const optional of ["line2", "notes"])
    if (typeof fields[optional] === "string" && fields[optional].trim() === "")
      fields[optional] = null;
  const typed = fields["postalCode"];
  if (typeof typed !== "string") return;
  const bare = typed.replace(/[\s-]/g, "").toUpperCase();
  if (bare.length === 6) fields["postalCode"] = `${bare.slice(0, 3)} ${bare.slice(3)}`;
}

export async function runTool(
  name: string,
  rawArgs: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!isTool(name) || (!ctx.bookings && BOOKING_TOOLS.includes(name))) return fail("unknown_tool");
  let args: unknown;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return fail("invalid_arguments");
  }
  if (args === null || typeof args !== "object" || Array.isArray(args))
    return fail("invalid_arguments");
  tidyAddress(args as Record<string, unknown>);
  // The model never sees a summary hash; our code fills it from the summary it sent.
  if (name === "confirm_order" || name === "confirm_booking") {
    (args as Record<string, unknown>)["summaryHash"] =
      ctx.state.pending?.summaryHash ?? "0".repeat(64);
  }
  const mapped = mapHandles(name, args as Record<string, unknown>, ctx.state);
  if (mapped === undefined) return fail("unknown_reference");
  const parsed = AGENT_TOOLS[name].input.safeParse(mapped);
  if (!parsed.success) {
    // The schema's own field names only (a path never holds a value), so the model can fix them.
    const fields = [
      ...new Set(
        parsed.error.issues
          .map((issue) => issue.path.join("."))
          .filter((p) => /^[A-Za-z0-9.]+$/.test(p)),
      ),
    ].slice(0, 5);
    return {
      result: { ok: false, error: "invalid_arguments", ...(fields.length > 0 ? { fields } : {}) },
    };
  }
  try {
    const out = await RUNNERS[name](parsed.data as never, ctx);
    // A summary sent: kept with the call that made it, to make it again if it changes (D-152).
    const drafted = name === "create_order_draft" || name === "create_booking_draft";
    if (drafted && out.result["status"] === "summary_sent" && ctx.state.pending !== undefined) {
      ctx.state.pending.redraft = { tool: name, args: rawArgs };
    }
    return out;
  } catch (error) {
    ctx.log.warn("tool_failed", {
      tool: name,
      code: error instanceof RpcError ? error.code : "unexpected",
    });
    return fail("unavailable");
  }
}

// --- Guards ------------------------------------------------------------------------------------

/** `verified_user`: an active, verified account. Unknown or unreachable fails closed. */
async function verified(ctx: ToolContext): Promise<UserProfile | ToolResult> {
  const profile = await ctx.profile();
  if (profile === undefined) return fail("account_unavailable");
  if (profile.verifiedAt === undefined || profile.status !== "active") return fail("not_verified");
  return profile;
}

const isProfile = (value: UserProfile | ToolResult): value is UserProfile => "userId" in value;

// --- Runners -----------------------------------------------------------------------------------

type Args<N extends Phase1Tool> = ReturnType<(typeof AGENT_TOOLS)[N]["input"]["parse"]>;

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

async function homePoint(ctx: ToolContext, userId: string) {
  if (ctx.services.user === undefined) return undefined;
  const page = await ctx.services.user.listAddresses(
    { userId, page: {} },
    { correlationId: ctx.correlationId },
  );
  const home = page.items.find((a) => a.isDefault) ?? page.items[0];
  return home?.address.point;
}

/** user-service's onboarding steps still being collected in chat (§10). */
const COLLECTING = new Set(["NEW", "LANGUAGE", "NAME", "ADDRESS"]);

/** Moves the onboarding step on; a step user-service refuses (already past it) is not an error. */
async function stepTo(
  ctx: ToolContext,
  userId: string,
  step: "NAME" | "ADDRESS" | "SETUP_LINK_SENT",
  data: { language?: "en" | "fr"; firstName?: string; addressId?: string },
): Promise<boolean> {
  if (ctx.services.user === undefined) return false;
  try {
    await ctx.services.user.setOnboardingStep(
      { userId, step, data, idempotencyKey: `${ctx.keyBase}:step_${step.toLowerCase()}` },
      { correlationId: ctx.correlationId },
    );
    return true;
  } catch (error) {
    if (error instanceof RpcError && error.code === "INVALID_TRANSITION") return false;
    throw error;
  }
}

/** A first name as a person writes it: letters, spaces, apostrophes and hyphens only. */
const cleanName = (name: string) =>
  name
    .replace(/[^\p{L}\p{M}' -]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);

/**
 * The summary our code sent, sent again (after the first name was saved, D-129), and marked shown
 * at order-booking (D-128 item 2, D-131: a confirmation is refused unless the current summary was
 * marked within 30 minutes). An expired or changed summary is dropped: a new one is needed.
 */
export async function showSummaryAgain(ctx: ToolContext): Promise<ToolResult> {
  return sendSummary(ctx, "summary_sent_again");
}

async function sendSummary(ctx: ToolContext, status: string): Promise<ToolResult> {
  const pending = ctx.state.pending;
  const draftId = pending === undefined ? undefined : ctx.state.handles[pending.draft];
  if (pending === undefined || draftId === undefined) return fail("no_summary");
  if (ctx.services.orders === undefined) return fail("unavailable");
  try {
    await ctx.services.orders.markSummaryShown(
      { draftId, summaryHash: pending.summaryHash, idempotencyKey: `${ctx.keyBase}:shown` },
      { correlationId: ctx.correlationId },
    );
  } catch (error) {
    // order-booking marks only orders so far: a booking draft it just made answers NOT_FOUND.
    // Its summary still goes out; confirming a booking is not built there either (PENDING.md).
    const bookingUnmarked =
      error instanceof RpcError && error.code === "NOT_FOUND" && pending.refType === "booking";
    if (bookingUnmarked) ctx.log.warn("booking_summary_unmarked", {});
    else if (
      error instanceof RpcError &&
      ["SUMMARY_CHANGED", "INVALID_TRANSITION", "NOT_FOUND"].includes(error.code)
    ) {
      ctx.log.warn("summary_mark_refused", { code: error.code });
      delete ctx.state.pending;
      return fail("summary_expired");
    } else throw error;
  }
  const fr = ctx.state.locale === "fr";
  ctx.outgoing.push({
    text: pending.summaryText,
    source: pending.refType === "order" ? "summary.product" : "summary.booking",
    buttons: [
      {
        id: `confirm:${pending.summaryHash}`,
        label:
          pending.refType === "order"
            ? fr
              ? "Passer la commande"
              : "Place order"
            : fr
              ? "Oui, réserver"
              : "Yes, book",
      },
    ],
  });
  pending.shownAt = ctx.now;
  pending.seq = ctx.message.seq + ctx.outgoing.length;
  delete pending.needsName;
  return { result: { ok: true, status }, endTurn: true };
}

type Draft = Awaited<ReturnType<NonNullable<Services["orders"]>["createDraft"]>>;

/**
 * How a draft's total is paid, for its summary's payment line (D-134, D-156; a saved card or a
 * link, never both, D-089 item 4): a link plan by secure link; a PIN plan on the saved card the
 * draft names, by brand and last four digits (order-booking's `savedCard`, from its step 6). A PIN
 * plan without its card, or a plan split between the two, has no summary (undefined).
 */
function paymentOf(draft: {
  paymentPlan: { walletCents: number; linkCents: number };
  savedCard?: { brand: string; last4: string } | undefined;
}): { kind: "link" } | { kind: "card"; brand: string; last4: string } | undefined {
  const { walletCents, linkCents } = draft.paymentPlan;
  if (walletCents === 0) return { kind: "link" };
  if (linkCents === 0 && walletCents > 0 && draft.savedCard !== undefined) {
    return { kind: "card", brand: draft.savedCard.brand, last4: draft.savedCard.last4 };
  }
  return undefined;
}

/** A store's address as the customer reads it: street, unit line when there is one, city. */
export const pickupAddress = (a: { line1: string; line2?: string | undefined; city: string }) =>
  [a.line1, a.line2, a.city]
    .filter((part) => part !== undefined)
    .join(", ")
    .slice(0, 160);

/** summary.product's variables from order-booking's draft (§4): its own lines, totals and plan. */
export function productSummaryVars(
  draft: Draft,
  pickup: Parameters<typeof pickupAddress>[0] | undefined,
  locale: "en" | "fr",
  now: number,
): Record<string, unknown> | undefined {
  const payment = paymentOf(draft);
  if (payment === undefined || draft.lines.length > 10) return undefined;
  if (draft.fulfilment === "pickup" && pickup === undefined) return undefined;
  const fr = locale === "fr";
  const t = draft.totals;
  const min = draft.etaAt === undefined ? undefined : minutesUntil(draft.etaAt, now);
  const about =
    min === undefined
      ? fr
        ? "bientôt"
        : "soon"
      : `${fr ? "environ" : "about"} ${String(min)} min`;
  return {
    vendorName: draft.vendorName.slice(0, 80),
    items: draft.lines.map((l) => ({ name: l.name, qty: l.qty, unitPriceCents: l.unitPriceCents })),
    fulfilment:
      pickup === undefined
        ? { kind: "delivery", feeCents: t.deliveryFeeCents, eta: about }
        : {
            kind: "pickup",
            address: pickupAddress(pickup),
            ready: min === undefined ? about : `${fr ? "dans" : "in"} ${about}`,
          },
    serviceFeeCents: t.serviceFeeCents,
    taxCents: t.taxCents,
    totalCents: t.totalCents,
    payment,
  };
}

type BookingDraft = Awaited<ReturnType<NonNullable<Services["orders"]>["createBookingDraft"]>>;

const DAY = 86_400_000;

/** The customer's time zone from their address's province (times are stored in UTC). */
const ZONES: Record<string, string> = {
  BC: "America/Vancouver",
  AB: "America/Edmonton",
  SK: "America/Regina",
  MB: "America/Winnipeg",
  ON: "America/Toronto",
  QC: "America/Toronto",
  NB: "America/Halifax",
  NS: "America/Halifax",
  PE: "America/Halifax",
  NL: "America/St_Johns",
  YT: "America/Whitehorse",
  NT: "America/Yellowknife",
  NU: "America/Iqaluit",
};
export const zoneOf = (province: string): string | undefined => ZONES[province];

/** "Fri, Dec 4, 3:12 p.m. GMT-05:00": the model writes times in UTC, so it needs the offset. */
export function localNow(now: number, zone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "longOffset",
  })
    .format(new Date(now))
    .replace(/ at /u, ", ");
}

/** An emergency call-out fee only for a service the emergency search found, for two hours. */
export function emergencyFor(state: ConversationState, serviceId: string, now: number): boolean {
  const e = state.emergency;
  return e !== undefined && now <= e.until && e.serviceIds.includes(serviceId);
}

/** "Sat, Dec 6, 2:00 p.m.–4:00 p.m." in the customer's zone and language. */
export function slotLabel(startIso: string, endIso: string, zone: string, locale: "en" | "fr") {
  const tag = locale === "fr" ? "fr-CA" : "en-CA";
  const day = new Intl.DateTimeFormat(tag, {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(startIso));
  const time = new Intl.DateTimeFormat(tag, { timeZone: zone, hour: "numeric", minute: "2-digit" });
  return `${day}, ${time.format(new Date(startIso))}–${time.format(new Date(endIso))}`;
}

/** summary.booking's variables from order-booking's booking draft (§4), paid as `paymentOf` says. */
export function bookingSummaryVars(
  draft: BookingDraft,
  zone: string,
  locale: "en" | "fr",
): Record<string, unknown> | undefined {
  const payment = paymentOf(draft);
  if (payment === undefined) return undefined;
  const t = draft.totals;
  return {
    vendorName: draft.vendorName.slice(0, 80),
    service: draft.serviceName,
    slot: slotLabel(draft.slotStart, draft.slotEnd, zone, locale),
    calloutFeeCents: draft.calloutFeeCents,
    serviceFeeCents: t.serviceFeeCents,
    taxCents: t.taxCents,
    totalCents: t.totalCents,
    payment,
  };
}

const minutesUntil = (iso: string, now: number) =>
  Math.max(1, Math.min(1440, Math.round((Date.parse(iso) - now) / 60_000)));

interface Slot {
  startsAt: string;
  endsAt: string;
}

/** A trade's free slots that have not started, from now to 14 days ahead (vendor-service). */
async function futureSlots(
  vendor: NonNullable<Services["vendor"]>,
  vendorId: string,
  ctx: ToolContext,
): Promise<Slot[]> {
  const { slots } = await vendor.getAvailability(
    {
      vendorId,
      range: {
        from: new Date(ctx.now).toISOString(),
        to: new Date(ctx.now + 14 * DAY).toISOString(),
      },
    },
    { correlationId: ctx.correlationId },
  );
  return slots.filter((s) => Date.parse(s.startsAt) > ctx.now);
}

/**
 * The asked time is taken: the trade's next three free times, each named in the customer's zone and
 * language (`when`) with its UTC start for the next draft (`at`; prompt rules 13 and 19).
 */
function slotTaken(
  future: readonly Slot[],
  zone: string,
  ctx: ToolContext,
  facts: Record<string, unknown> = {},
): ToolResult {
  return fail("slot_taken", {
    ...facts,
    freeSlots: future.slice(0, 3).map((s) => ({
      at: s.startsAt,
      when: slotLabel(s.startsAt, s.endsAt, zone, ctx.state.locale),
    })),
  });
}

/** The order value of items from this conversation's search results, all at one location. */
function orderValue(
  ctx: ToolContext,
  items: readonly { productId: string; qty: number }[],
  locationId: string,
): number | undefined {
  let sum = 0;
  for (const item of items) {
    const known = ctx.state.prices?.[item.productId];
    if (known?.locationId !== locationId) return undefined;
    sum += known.priceCents * item.qty;
  }
  return sum;
}

/** One of the customer's saved addresses, or the default one for null. */
async function addressOf(ctx: ToolContext, userId: string, addressId: string | null) {
  if (ctx.services.user === undefined) return undefined;
  const page = await ctx.services.user.listAddresses(
    { userId, page: { limit: 50 } },
    { correlationId: ctx.correlationId },
  );
  return addressId === null
    ? (page.items.find((a) => a.isDefault) ?? page.items[0])
    : page.items.find((a) => a.addressId === addressId);
}

const RUNNERS: { [N in Phase1Tool]: (args: Args<N>, ctx: ToolContext) => Promise<ToolResult> } = {
  /**
   * `onboarding_only`: a person still signing up (not verified), or the first name a delivery
   * summary needs (D-129). Each answer goes to user-service; the step moves on in code.
   */
  async save_onboarding_field(args, ctx) {
    const profile = await ctx.profile();
    if (profile === undefined) return fail("account_unavailable");
    const forSummary = args.field === "name" && ctx.state.pending?.needsName === true;
    if (profile.verifiedAt !== undefined && !forSummary) return fail("already_set_up");
    if (ctx.services.user === undefined) return fail("unavailable");
    const meta = { correlationId: ctx.correlationId };
    const userId = profile.userId;
    const key = `${ctx.keyBase}:onb_${args.field}`;
    const collecting = COLLECTING.has(profile.onboardingStep) && profile.verifiedAt === undefined;
    if (args.field === "language" && args.language !== null) {
      await ctx.services.user.updateProfile(
        { userId, language: args.language, idempotencyKey: key },
        meta,
      );
      ctx.state.locale = args.language;
      if (collecting) await stepTo(ctx, userId, "NAME", { language: args.language });
      return { result: { ok: true, status: "saved" } };
    }
    if (args.field === "name" && args.name !== null) {
      const firstName = cleanName(args.name);
      // Never invented (D-129): the name must be in the person's own latest message.
      const own = ctx.message.kind === "text" ? normalize(ctx.message.text) : "";
      if (firstName === "" || !own.includes(normalize(firstName))) return fail("invalid_name");
      await ctx.services.user.updateProfile({ userId, firstName, idempotencyKey: key }, meta);
      if (forSummary) return showSummaryAgain(ctx);
      if (collecting) await stepTo(ctx, userId, "ADDRESS", { firstName });
      return { result: { ok: true, status: "saved" } };
    }
    if (args.field === "address" && args.address !== null) {
      const a = args.address;
      try {
        const saved = await ctx.services.user.addAddress(
          {
            userId,
            address: {
              line1: a.line1,
              ...(a.line2 === null ? {} : { line2: a.line2 }),
              city: a.city,
              province: a.province,
              postalCode: a.postalCode,
              country: "CA",
              ...(a.notes === null ? {} : { notes: a.notes }),
            },
            makeDefault: true,
            idempotencyKey: key,
          },
          meta,
        );
        if (collecting) await stepTo(ctx, userId, "ADDRESS", { addressId: saved.addressId });
        return {
          result: {
            ok: true,
            status: "saved",
            address: handleFor(ctx.state, "address", saved.addressId),
          },
        };
      } catch (error) {
        if (error instanceof RpcError && error.code === "NOT_SERVED") {
          ctx.outgoing.push(fromTemplate("onboarding.not_served", ctx.state.locale, {}));
          return { result: { ok: false, error: "not_served" }, endTurn: true };
        }
        if (error instanceof RpcError && error.code === "VALIDATION_FAILED")
          return fail("address_not_found");
        throw error;
      }
    }
    return fail("invalid_arguments");
  },

  /** `onboarding_only`: the `setup` link (OTP, terms, PIN, email), texted by our code (§10). */
  async send_setup_link(_args, ctx) {
    const profile = await ctx.profile();
    if (profile === undefined) return fail("account_unavailable");
    if (profile.verifiedAt !== undefined) return fail("already_set_up");
    // Once per turn: a second call in the same turn would re-key the link just texted.
    if (ctx.outgoing.some((m) => m.source === "onboarding.setup_link")) {
      return { result: { ok: true, status: "link_sent" }, endTurn: true };
    }
    if (ctx.services.auth === undefined || ctx.services.user === undefined)
      return fail("unavailable");
    // The chat steps first (§10): a first name and a saved address. user-service does not check it.
    if (profile.firstName === undefined) return fail("missing_steps");
    const addresses = await ctx.services.user.listAddresses(
      { userId: profile.userId, page: {} },
      { correlationId: ctx.correlationId },
    );
    if (addresses.items.length === 0) return fail("missing_steps");
    if (
      profile.onboardingStep !== "SETUP_LINK_SENT" &&
      !(await stepTo(ctx, profile.userId, "SETUP_LINK_SENT", {}))
    ) {
      return fail("missing_steps");
    }
    const link = await ctx.services.auth.createSecureLink(
      { purpose: "setup", userId: profile.userId, idempotencyKey: `${ctx.keyBase}:setup` },
      { correlationId: ctx.correlationId },
    );
    ctx.outgoing.push({
      ...fromTemplate("onboarding.setup_link", ctx.state.locale, { url: link.url }),
      linkButton: { label: ctx.state.locale === "fr" ? "Ouvrir" : "Open", url: link.url },
      // A redelivered turn re-keys this link: its new text must not be dropped as a repeat.
      sendKey: await withUrlDigest(`${ctx.keyBase}:setup`, link.url),
    });
    return { result: { ok: true, status: "link_sent" }, endTurn: true };
  },

  /**
   * "Show my Vault" (D-156 item 2): the wallet's `createVaultLink` (the `vault` link, 15 minutes,
   * minted at auth-security) for the verified sender, texted by our code in `vault.link`; the model
   * gets a status, never the link, which is stored nowhere. Off (VAULT_ENABLED) or the wallet not
   * bound: `vault_unavailable`. Keyed by the inbound message, so a redelivered turn re-keys the same
   * link (the earlier token dies), and its text goes under a key naming the URL, so the gateway
   * sends the new one rather than drop it as a repeat; IDEMPOTENCY_KEY_REUSED (that link expired or
   * was voided) is asked once more under a new key. Once per turn: a second call in the same turn
   * would re-key the link just texted. A summary or cancel offer still waiting is withdrawn when the
   * link goes (as for a `payment.failed` text): a later "ok" answers the Vault text, never them, and
   * the default card may change in the Vault. The refusals the model can explain become statuses
   * (prompt rule 18).
   */
  async show_vault(_args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.outgoing.some((m) => m.source === "vault.link")) {
      return { result: { ok: true, status: "link_sent" }, endTurn: true };
    }
    const vault = ctx.services.vault;
    if (vault === undefined) return fail("vault_unavailable");
    const ask = (idempotencyKey: string) =>
      vault.createVaultLink(
        { userId: profile.userId, idempotencyKey },
        { correlationId: ctx.correlationId },
      );
    let link;
    try {
      link = await ask(`${ctx.keyBase}:vault`).catch((error: unknown) => {
        if (error instanceof RpcError && error.code === "IDEMPOTENCY_KEY_REUSED") return undefined;
        throw error;
      });
      // The link under this key expired or was voided (IDEMPOTENCY_KEY_REUSED), or a turn run
      // again near its end re-keyed it with under a minute left (its earlier token now dead): one
      // fresh link under a new key instead.
      if (link === undefined || !linkUsable(link.expiresAt, ctx.now)) {
        link = await ask(`${ctx.keyBase}:vault:${uuidv7()}`);
      }
    } catch (error) {
      if (error instanceof RpcError) {
        if (error.code === "IDEMPOTENCY_KEY_REUSED") return fail("unavailable");
        const status = vaultLinkRefusal(error.code);
        if (status !== undefined) return fail(status);
      }
      throw error;
    }
    if (!linkUsable(link.expiresAt, ctx.now)) return fail("unavailable");
    const fr = ctx.state.locale === "fr";
    ctx.outgoing.push({
      ...fromTemplate("vault.link", ctx.state.locale, {
        url: link.url,
        expiresMinutes: expiresMinutes(link.expiresAt, ctx.now),
      }),
      linkButton: { label: fr ? "Ouvrir mon coffre" : "Open my Vault", url: link.url },
      sendKey: await withUrlDigest(`${ctx.keyBase}:vault`, link.url),
    });
    delete ctx.state.pending;
    delete ctx.state.pendingCancel;
    return { result: { ok: true, status: "link_sent" }, endTurn: true };
  },

  async search_products(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.catalogue === undefined) return fail("unavailable");
    const point = await homePoint(ctx, profile.userId);
    if (point === undefined) return fail("no_address");
    const out = await ctx.services.catalogue.searchProducts(
      {
        query: args.query,
        userPoint: point,
        fulfilment: args.fulfilment ?? profile.fulfilmentDefault ?? "delivery",
        limit: 8,
      },
      { correlationId: ctx.correlationId },
    );
    return {
      result: {
        ok: true,
        items: out.items.map((hit) => {
          keepPrice(ctx.state, hit.productId, {
            priceCents: hit.priceCents,
            locationId: hit.locationId,
            vendorId: hit.vendorId,
          });
          return {
            item: handleFor(ctx.state, "item", hit.productId),
            store: handleFor(ctx.state, "store", hit.vendorId),
            location: handleFor(ctx.state, "location", hit.locationId),
            storeName: hit.vendorName,
            name: hit.name,
            size: hit.sizeLabel ?? null,
            price: dollars(hit.priceCents),
            inStock: hit.inStock,
            distanceKm: Math.round(hit.distanceM / 100) / 10,
            etaMinutes: hit.etaMinutes ?? null,
          };
        }),
      },
    };
  },

  async search_services(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.catalogue === undefined) return fail("unavailable");
    const home = await addressOf(ctx, profile.userId, null);
    const zone = home === undefined ? undefined : zoneOf(home.address.province);
    const point = home?.address.point;
    if (zone === undefined || point === undefined) return fail("no_address");
    const category = CategorySlug.safeParse(args.category);
    const catalogue = ctx.services.catalogue;
    const search = (slug?: string) =>
      catalogue.searchServices(
        {
          need: args.need,
          ...(slug === undefined ? {} : { category: slug }),
          userPoint: point,
          at: args.at ?? new Date(ctx.now).toISOString(),
          emergency: args.emergency,
        },
        { correlationId: ctx.correlationId },
      );
    const notServed = (error: unknown) => error instanceof RpcError && error.code === "NOT_SERVED";
    let out;
    let categorySetAside = false;
    try {
      try {
        out = await search(category.success ? category.data : undefined);
      } catch (error) {
        // The model guesses the category (no list is given to it): one no pro uses finds no one,
        // so search again on the need alone.
        if (!category.success || !notServed(error)) throw error;
        categorySetAside = true;
        out = await search();
      }
    } catch (error) {
      // No pro is offered at the address at that time (out of area, closed, no free slot, paused
      // or documents expired then): say so, never "unavailable". An old emergency search ends here.
      if (notServed(error)) {
        delete ctx.state.emergency;
        return fail("no_pros_found");
      }
      throw error;
    }
    // A booking of one of these services soon after is an emergency one (the call-out fee differs).
    if (args.emergency)
      ctx.state.emergency = {
        serviceIds: out.items.map((hit) => hit.serviceId),
        until: ctx.now + 2 * 3_600_000,
      };
    else delete ctx.state.emergency;
    return {
      result: {
        ok: true,
        now: localNow(ctx.now, zone),
        // The category was set aside: these may be another trade, named by each pro's category.
        ...(categorySetAside ? { categorySetAside: true } : {}),
        pros: out.items.map((hit) => ({
          service: handleFor(ctx.state, "service", hit.serviceId),
          pro: handleFor(ctx.state, "pro", hit.vendorId),
          proName: hit.vendorName,
          name: hit.name,
          category: hit.category,
          calloutFee: dollars(hit.calloutFeeCents),
          arrivesAt: hit.arrivalAt ?? null,
          rating: hit.rating ?? null,
        })),
      },
    };
  },

  async get_delivery_quote(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    const { vendor, delivery } = ctx.services;
    if (vendor === undefined || delivery === undefined) return fail("unavailable");
    const value = orderValue(ctx, args.items, args.locationId);
    if (value === undefined) return fail("search_first");
    const dropoff = await addressOf(ctx, profile.userId, args.addressId);
    if (dropoff === undefined) return fail("no_address");
    const meta = { correlationId: ctx.correlationId };
    const pickup = await vendor.getPickupLocation({ locationId: args.locationId }, meta);
    try {
      const { best } = await delivery.quote(
        {
          pickup: pickup.address,
          dropoff: dropoff.address,
          orderValueCents: value,
          readyAt: new Date(ctx.now).toISOString(),
        },
        meta,
      );
      return {
        result: {
          ok: true,
          quote: handleFor(ctx.state, "quote", best.quoteId),
          address: handleFor(ctx.state, "address", dropoff.addressId),
          // No fee: the courier's is before the platform's adjustment; the summary has the real one.
          arrivesInMinutes: minutesUntil(best.etaAt, ctx.now),
        },
      };
    } catch (error) {
      if (error instanceof RpcError && error.code === "NO_COVERAGE")
        return fail("no_delivery_here");
      throw error;
    }
  },

  async create_order_draft(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.orders === undefined || ctx.services.vendor === undefined)
      return fail("unavailable");
    // One store and one location per order, from the customer's own search results.
    const known = args.items.map((item) => ctx.state.prices?.[item.productId]);
    const first = known[0];
    if (first === undefined || known.some((k) => k === undefined)) return fail("search_first");
    if (known.some((k) => k?.vendorId !== args.vendorId || k.locationId !== first.locationId))
      return fail("one_store_per_order");
    let addressId: string | undefined;
    if (args.fulfilment === "delivery") {
      if (args.deliveryQuoteId === null) return fail("quote_first");
      addressId = (await addressOf(ctx, profile.userId, args.addressId))?.addressId;
      if (addressId === undefined) return fail("no_address");
    }
    const meta = { correlationId: ctx.correlationId };
    let draft;
    try {
      draft = await ctx.services.orders.createDraft(
        {
          userId: profile.userId,
          vendorId: args.vendorId,
          locationId: first.locationId,
          items: args.items,
          fulfilment: args.fulfilment,
          ...(addressId === undefined ? {} : { addressId }),
          ...(args.deliveryQuoteId === null ? {} : { deliveryQuoteId: args.deliveryQuoteId }),
          idempotencyKey: `${ctx.keyBase}:draft`,
        },
        meta,
      );
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      // D-136: a delivery the courier could not complete (the store has no public phone, or the
      // customer none) is refused before the summary; pickup still works.
      if (args.fulfilment === "delivery" && error.code === "NOT_SERVED")
        return fail("no_delivery_offer_pickup");
      if (error.code === "PHONE_REQUIRED") {
        return fail("phone_required_offer_pickup");
      }
      if (error.code === "USER_NOT_VERIFIED") return fail("not_verified");
      const known = [
        "OUT_OF_STOCK",
        "VENDOR_CLOSED",
        "NOT_SERVED",
        "QUOTE_EXPIRED",
        "RESTRICTED_ITEM",
      ];
      if (known.includes(error.code)) return fail(error.code.toLowerCase());
      throw error;
    }
    let pickup;
    if (draft.fulfilment === "pickup") {
      pickup = (await ctx.services.vendor.getPickupLocation({ locationId: first.locationId }, meta))
        .address;
    }
    const vars = productSummaryVars(draft, pickup, ctx.state.locale, ctx.now);
    if (vars === undefined) return fail("unavailable");
    const summary = fromTemplate("summary.product", ctx.state.locale, vars);
    const t = draft.totals;
    ctx.state.pending = {
      refType: "order",
      draft: handleFor(ctx.state, "draft", draft.draftId),
      ref: draft.ref,
      summaryHash: draft.summaryHash,
      shownAt: ctx.now,
      seq: ctx.message.seq,
      summaryText: summary.text,
      totalCents: t.totalCents,
      locationId: first.locationId,
    };
    delete ctx.state.pendingCancel;
    // Never left behind for a summary that did not go out (a failed mark).
    return sendSummary(ctx, "summary_sent").catch((error: unknown) => {
      delete ctx.state.pending;
      throw error;
    });
  },

  async create_booking_draft(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    const { orders, vendor } = ctx.services;
    if (orders === undefined || vendor === undefined) return fail("unavailable");
    const home = await addressOf(ctx, profile.userId, args.addressId);
    if (home === undefined) return fail("no_address");
    const meta = { correlationId: ctx.correlationId };
    const zone = zoneOf(home.address.province);
    if (zone === undefined) return fail("no_address");
    const at = Date.parse(args.at);
    const future = await futureSlots(vendor, args.vendorId, ctx);
    const freeTimes = () => slotTaken(future, zone, ctx);
    // The free slot the asked time falls in; none: the trade's next free times.
    const slot = future.find((s) => Date.parse(s.startsAt) <= at && at < Date.parse(s.endsAt));
    if (slot === undefined) return freeTimes();
    let draft;
    try {
      draft = await orders.createBookingDraft(
        {
          userId: profile.userId,
          vendorId: args.vendorId,
          serviceId: args.serviceId,
          slotStart: slot.startsAt,
          slotEnd: slot.endsAt,
          emergency: emergencyFor(ctx.state, args.serviceId, ctx.now),
          addressId: home.addressId,
          // Model-written text for the trade: no links, numbers or emails planted in it.
          notes: scrub(args.description).slice(0, 500),
          idempotencyKey: `${ctx.keyBase}:booking`,
        },
        meta,
      );
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      if (error.code === "SLOT_TAKEN") return freeTimes();
      const codes: Record<string, string> = {
        VENDOR_CLOSED: "pro_unavailable",
        NOT_SERVED: "not_served_at_address",
        USER_NOT_VERIFIED: "not_verified",
        QUOTE_EXPIRED: "quote_expired",
        VALIDATION_FAILED: "invalid_booking",
      };
      const code = codes[error.code];
      if (code !== undefined) return fail(code);
      throw error;
    }
    const vars = bookingSummaryVars(draft, zone, ctx.state.locale);
    if (vars === undefined) return fail("unavailable");
    const summary = fromTemplate("summary.booking", ctx.state.locale, vars);
    ctx.state.pending = {
      refType: "booking",
      draft: handleFor(ctx.state, "draft", draft.draftId),
      ref: draft.ref,
      summaryHash: draft.summaryHash,
      shownAt: ctx.now,
      seq: ctx.message.seq,
      summaryText: summary.text,
      totalCents: draft.totals.totalCents,
      booking: { service: draft.serviceName, zone },
    };
    delete ctx.state.pendingCancel;
    return sendSummary(ctx, "summary_sent").catch((error: unknown) => {
      delete ctx.state.pending;
      throw error;
    });
  },

  async track(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.orders === undefined) return fail("unavailable");
    // order-booking has no "latest order" lookup: null is the latest this conversation texted a link for.
    const latest = ctx.state.refs?.at(-1);
    if (args.ref === null && latest === undefined) return fail("ref_needed");
    const out = await ctx.services.orders.getStatus(
      args.ref === null
        ? { refId: latest?.refId, userId: profile.userId }
        : { ref: args.ref, userId: profile.userId },
      { correlationId: ctx.correlationId },
    );
    // Found with the customer's own user id: theirs, so its updates may come to this number.
    ctx.routes.push({ refId: out.refId, refType: out.refType, ref: out.ref });
    // Never the courier's tracking link: links are our templates, not model text.
    return {
      result: {
        ok: true,
        ref: out.ref,
        status: out.status,
        store: out.vendorName,
        etaAt: out.etaAt ?? null,
      },
    };
  },

  async cancel(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.orders === undefined) return fail("unavailable");
    const meta = { correlationId: ctx.correlationId };
    // own_orders_cancel: found by ref with the customer's own user id, or NOT_FOUND.
    const status = await ctx.services.orders
      .getStatus({ ref: args.ref, userId: profile.userId }, meta)
      .catch((error: unknown) => {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
        throw error;
      });
    if (status === undefined) return fail("not_found");
    ctx.routes.push({ refId: status.refId, refType: status.refType, ref: status.ref });
    const orders = ctx.services.orders;
    const ask = (confirm: boolean, key: string) =>
      orders.cancel(
        {
          refId: status.refId,
          by: "user",
          reason: args.reason ?? "customer asked",
          confirm,
          idempotencyKey: `${ctx.keyBase}:${key}`,
        },
        meta,
      );
    const refused = (error: unknown) => cancelRefused(error, status, profile.userId, ctx);
    // Only works out the refund (confirm: false); nothing is cancelled here.
    let quote;
    try {
      quote = await ask(false, "cancel_quote");
    } catch (error) {
      return refused(error);
    }
    const paidCents = quote.refundCents + quote.keptCents;
    if (paidCents <= 0) return fail("nothing_paid");
    if (quote.keptCents > 0 && status.refType === "booking") {
      // A booking's late cancel (D-184 item 8): order-booking cancels nothing here and answers the
      // `late_cancel` PIN page, which our code texts; the page decides, never a chat yes. The key
      // is the turn's: a turn run again re-mints the link, and its text goes under the new URL's
      // own key (`withUrlDigest`), as `show_vault`.
      let out;
      try {
        out = await ask(true, "late_cancel");
      } catch (error) {
        return refused(error);
      }
      if (out.cancelled) return { result: { ok: true, status: "cancelled" } };
      if (out.cancelUrl === undefined) return fail("unavailable");
      ctx.outgoing.push({
        ...fromTemplate("cancel.confirm", ctx.state.locale, {
          ref: status.ref,
          refundCents: out.refundCents,
          paidCents: out.refundCents + out.keptCents,
          refundTo: "card",
          cancelUrl: out.cancelUrl,
          booking: true,
        }),
        sendKey: await withUrlDigest(`${ctx.keyBase}:late_cancel`, out.cancelUrl),
        withdraws: true,
      });
      delete ctx.state.pending;
      delete ctx.state.pendingCancel;
      return { result: { ok: true, status: "cancel_link_sent" }, endTurn: true };
    }
    if (quote.keptCents > 0) {
      // Costs the customer money: confirmed only on a secure page our code texts (D-074). No link
      // purpose exists for it yet (PLAN-step16.md), so nothing is offered in chat.
      return {
        result: {
          ok: false,
          error: "paid_cancellation_needs_secure_page",
          refund: dollars(quote.refundCents),
          paid: dollars(paidCents),
        },
      };
    }
    // A full refund: our code shows the amount; the customer's next message decides (src/turn.ts).
    ctx.outgoing.push(
      fromTemplate(
        "cancel.confirm",
        ctx.state.locale,
        { ref: status.ref, refundCents: quote.refundCents, paidCents, refundTo: "card" },
        { confirm: `cancel:${status.ref}`, keep: `keep:${status.ref}` },
      ),
    );
    ctx.state.pendingCancel = {
      ref: status.ref,
      refId: status.refId,
      refundCents: quote.refundCents,
      paidCents,
      shownAt: ctx.now,
      // The offer is the next message our code sends after the customer's.
      seq: ctx.message.seq + 1,
    };
    return { result: { ok: true, status: "refund_shown" }, endTurn: true };
  },

  confirm_order: async (args, ctx) => confirm("order", args.draftId, ctx),
  confirm_booking: async (args, ctx) => confirm("booking", args.draftId, ctx),

  /**
   * handoff.requested needs the user's id (packages/contracts): an unknown sender has none
   * (PLAN-step16.md item 9), and no user id is known until user-service's entrypoint for this
   * service exists, so it answers that no person can take over. With one: human mode, the
   * `handoff.started` template, and the event written with the turn (src/conversation.ts).
   */
  async handoff_to_human(args, ctx) {
    const profile = await ctx.profile();
    if (profile === undefined) return fail("no_person_available_yet");
    ctx.state.handoff = true;
    ctx.state.handoffSince = ctx.now;
    ctx.state.handoffUserId = profile.userId;
    ctx.outgoing.push(fromTemplate("handoff.started", ctx.state.locale, {}));
    return {
      result: { ok: true, status: "person_asked" },
      endTurn: true,
      handoff: { userId: profile.userId, reason: args.reason },
    };
  },
};

/** A booking from here on has started: no cancel, only a dispute (D-185). */
const WORK_STARTED = new Set([
  "STARTED",
  "FINAL_QUOTE_PENDING",
  "FINAL_APPROVED",
  "DONE",
  "COMPLETED",
]);

/**
 * order-booking refused the cancel (INVALID_TRANSITION). Its details (the state now, D-185 item 3)
 * do not reach us through the sdk's RpcError, so the state is read again with `getStatus` (the
 * earlier read if that fails). A booking whose work started answers `work_started`: the model says
 * so in plain words and offers to report a problem (prompt rule 20). Anything else, `cannot_cancel`
 * with its status. Other errors go on as before.
 */
async function cancelRefused(
  error: unknown,
  before: { refType: "order" | "booking"; refId: string; ref: string; status: string },
  userId: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!(error instanceof RpcError) || error.code !== "INVALID_TRANSITION") throw error;
  const now = await ctx.services.orders
    ?.getStatus({ refId: before.refId, userId }, { correlationId: ctx.correlationId })
    .catch(() => undefined);
  const status = now?.status ?? before.status;
  if (before.refType === "booking" && WORK_STARTED.has(status)) {
    return {
      result: {
        ok: false,
        error: "work_started",
        kind: "booking",
        ref: before.ref,
        canReportProblem: true,
      },
    };
  }
  return fail("cannot_cancel", { kind: before.refType, ref: before.ref, status });
}

/**
 * The cancellation the customer confirmed in chat (src/turn.ts, a full refund only): order-booking
 * cancels as `user`, and our code says so. The key is the offer's, so a repeat cancels once.
 */
export async function cancelConfirmed(
  offer: { ref: string; refId: string; shownAt: number },
  ctx: ToolContext,
): Promise<Outgoing[] | undefined> {
  if (ctx.services.orders === undefined) return undefined;
  const out = await ctx.services.orders.cancel(
    {
      refId: offer.refId,
      by: "user",
      reason: "customer asked",
      confirm: true,
      idempotencyKey: `ao-cancel-${offer.refId}-${String(offer.shownAt)}`,
    },
    { correlationId: ctx.correlationId },
  );
  if (!out.cancelled) return undefined;
  // order.cancelled from order-booking says the same: the DO skips it for this ref (src/conversation.ts).
  ctx.state.recent = [...ctx.state.recent, `cancelled:${offer.refId}`].slice(-50);
  return [
    fromTemplate("order.cancelled", ctx.state.locale, {
      ref: offer.ref,
      reason: "customer",
      refundCents: out.refundCents,
      refundTo: "card",
    }),
  ];
}

/** Statuses at which a draft still waits for its summary's approval. */
const BEFORE_APPROVAL = new Set(["DRAFT", "SUMMARY_SHOWN"]);
/** What the model is told for a draft past its summary: only BOOKED onwards is "confirmed". */
function pastSummaryCode(status: string): string {
  if (status === "AWAITING_PAYMENT") return "awaiting_payment";
  if (status === "EXPIRED" || status === "FAILED") return "summary_expired";
  if (/CANCELLED|DECLINED|NO_SHOW|UNCLAIMED|DELIVERY_FAILED/.test(status)) return "cancelled";
  return "already_confirmed";
}

/** The order or booking whose link our code texted: `track`'s latest, and its updates' facts. */
export function rememberRef(
  state: ConversationState,
  refId: string,
  pending: Pick<PendingSummary, "refType" | "ref" | "booking" | "locationId">,
): void {
  if (pending.ref === undefined) return;
  const note = {
    refId,
    refType: pending.refType,
    ref: pending.ref,
    ...(pending.locationId === undefined ? {} : { locationId: pending.locationId }),
    ...pending.booking,
  };
  state.refs = [...(state.refs ?? []).filter((r) => r.refId !== refId), note].slice(-10);
}

/**
 * A confirm call for a draft with no summary waiting (staging, 2026-12-05: a customer who had paid
 * said "paid" and the model confirmed again). If order-booking says that draft, the customer's own,
 * is already past its summary, the model gets its status as `track` gives it, so it reports that
 * instead of asking for approval again. Nothing is confirmed or sent here.
 */
/** A summary past its yes: an EXPIRED draft is made again (D-152), otherwise its status. */
async function pastThisSummary(
  refType: "order" | "booking",
  draftId: string,
  pending: PendingSummary,
  ctx: ToolContext,
): Promise<ToolResult> {
  const past = await pastSummary(refType, draftId, ctx);
  if (past.result["status"] === "EXPIRED") return summaryChanged(refType, pending.redraft, ctx);
  delete ctx.state.pending;
  return past;
}

async function pastSummary(
  refType: "order" | "booking",
  refId: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const none = fail("no_summary_for_this_draft");
  // As `track`: a verified, active account only.
  const profile = await verified(ctx);
  if (!isProfile(profile) || ctx.services.orders === undefined) return none;
  const out = await ctx.services.orders
    .getStatus({ refId, userId: profile.userId }, { correlationId: ctx.correlationId })
    .catch((error: unknown) => {
      if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
      throw error;
    });
  if (out === undefined || BEFORE_APPROVAL.has(out.status)) return none;
  ctx.routes.push({ refId: out.refId, refType: out.refType, ref: out.ref });
  return {
    result: {
      ok: false,
      error: pastSummaryCode(out.status),
      // The model may have used the other kind's tool: the kind says which one this is.
      kind: out.refType,
      ref: out.ref,
      status: out.status,
      store: out.vendorName,
      etaAt: out.etaAt ?? null,
    },
  };
}

/**
 * The summary changed under the customer's yes (D-152): dropped, and the same draft call made
 * again under this turn's own key, so a new summary goes out (its own approval needed: it is sent
 * after the yes). Its failure (a slot still held: slot_taken; an expired quote) goes to the model.
 */
async function summaryChanged(
  refType: "order" | "booking",
  redraft: PendingSummary["redraft"],
  ctx: ToolContext,
): Promise<ToolResult> {
  delete ctx.state.pending;
  ctx.log.warn("summary_changed", { kind: refType, redraft: redraft !== undefined });
  if (redraft === undefined) return fail("summary_changed", { kind: refType });
  const again = await runTool(redraft.tool, redraft.args, {
    ...ctx,
    keyBase: `${ctx.keyBase}:redraft`,
  });
  return {
    result: { ok: false, error: "summary_changed", kind: refType, newDraft: again.result },
    ...(again.endTurn === true ? { endTurn: true } : {}),
  };
}

/**
 * order-booking's refusals of a yes that the draft step also meets, and the draft step's own answer
 * for each (create_order_draft, create_booking_draft): a booking's time taken since its summary
 * (SLOT_TAKEN, its hold at vendor-service lost to another booking, or the slot started), the store
 * or the pro closed or paused (VENDOR_CLOSED), an item no longer in stock (OUT_OF_STOCK).
 */
const GONE_AT_YES: Record<"order" | "booking", ReadonlyMap<string, string>> = {
  order: new Map([
    ["VENDOR_CLOSED", "vendor_closed"],
    ["OUT_OF_STOCK", "out_of_stock"],
  ]),
  booking: new Map([
    ["SLOT_TAKEN", "slot_taken"],
    ["VENDOR_CLOSED", "pro_unavailable"],
  ]),
};

/** The pro of a booking summary: the handle in the create_booking_draft call that made it. */
function proOf(pending: PendingSummary, state: ConversationState): string | undefined {
  if (pending.redraft?.tool !== "create_booking_draft") return undefined;
  let args: unknown;
  try {
    args = JSON.parse(pending.redraft.args);
  } catch {
    return undefined;
  }
  if (args === null || typeof args !== "object") return undefined;
  return idFor(state, "pro", (args as Record<string, unknown>)["vendorId"]);
}

/**
 * A yes that order-booking refused because the summary can't go ahead as it was (`GONE_AT_YES`).
 * Nothing was confirmed or charged, and order-booking leaves the draft as it was; but the summary is
 * withdrawn here, so no later yes answers it (as for D-158's withdrawn summaries), and nothing is
 * texted by our code: the model answers in this turn (prompt rule 19) from what the draft step would
 * have said. A taken time gets the trade's next three free times, as create_booking_draft gives them;
 * when they cannot be read (the pro unknown, vendor-service failing), none, never `error.generic`.
 */
async function summaryWithdrawn(
  refType: "order" | "booking",
  code: string,
  answer: string,
  pending: PendingSummary,
  ctx: ToolContext,
): Promise<ToolResult> {
  delete ctx.state.pending;
  ctx.log.warn("summary_withdrawn", { kind: refType, code });
  if (answer !== "slot_taken") return fail(answer, { kind: refType });
  const pro = proOf(pending, ctx.state);
  const zone = pending.booking?.zone;
  const vendor = ctx.services.vendor;
  if (pro === undefined || zone === undefined || vendor === undefined) {
    return fail("slot_taken", { kind: refType, freeSlots: [] });
  }
  const future = await futureSlots(vendor, pro, ctx).catch((error: unknown) => {
    ctx.log.warn("free_times_unavailable", {
      code: error instanceof RpcError ? error.code : "unexpected",
    });
    return [];
  });
  return slotTaken(future, zone, ctx, { kind: refType });
}

/**
 * `confirm_order` / `confirm_booking` (guard `confirmation`). The draft must be the one our code
 * sent a summary for, of that kind; then the consent check on the customer's own latest message.
 * Only `approved` calls order-booking, and our code texts the link from its answer. The model is
 * told "link_sent", never the link.
 */
export async function confirm(
  refType: "order" | "booking",
  draftId: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const pending = ctx.state.pending;
  if (pending?.refType !== refType || idFor(ctx.state, "draft", pending.draft) !== draftId) {
    // A live summary is waiting for another draft (staging 2026-12-05: confirm_order named the
    // paid booking): point the model at it, never report another draft's status as this one's.
    // An expired summary, or one whose handle is gone, no longer hides the named draft's status.
    if (
      pending !== undefined &&
      ctx.now - pending.shownAt < SUMMARY_TTL_MS &&
      idFor(ctx.state, "draft", pending.draft) !== undefined
    ) {
      return {
        result: {
          ok: false,
          error: "summary_waiting_for_another_draft",
          waiting: { kind: pending.refType, draftId: pending.draft, ref: pending.ref ?? null },
        },
      };
    }
    return pastSummary(refType, draftId, ctx);
  }
  const decision = await checkConsent({
    pending,
    message: ctx.message,
    latestCustomerSeq: ctx.message.seq,
    now: ctx.now,
    classify: ctx.classify,
  });
  if (decision.result !== "approved") {
    return { result: { ok: false, error: "not_approved", reading: decision.result } };
  }
  if (ctx.services.orders === undefined) return fail("unavailable");
  // One key per summary (D-164): a yes to the same summary in any later message repeats the first
  // call, so order-booking answers it as the first (its stored answer today; a fresh link for the
  // same summary once it keeps no link URL) instead of INVALID_TRANSITION and a status with no
  // link. Never a second confirmation: a confirmed summary never waits for a yes again.
  const input = {
    draftId,
    summaryHash: pending.summaryHash,
    idempotencyKey: `ao-confirm:${draftId}:${pending.summaryHash}`,
  };
  const meta = { correlationId: ctx.correlationId };
  let out;
  try {
    out =
      refType === "order"
        ? await ctx.services.orders.requestConfirmation(input, meta)
        : await ctx.services.orders.requestBookingConfirmation(input, meta);
  } catch (error) {
    // A delivery for a customer with no first name (D-129): ask for it; the same summary follows.
    if (error instanceof RpcError && error.code === "FIRST_NAME_REQUIRED") {
      pending.needsName = true;
      ctx.outgoing.push(
        fromTemplate("onboarding.ask_name", ctx.state.locale, { forDelivery: true }),
      );
      return { result: { ok: false, error: "first_name_needed" }, endTurn: true };
    }
    // D-152: the summary can no longer be confirmed (re-priced, past its mark, or its link expired
    // and order-booking closed it). Never kept: our code makes the same draft again and sends its
    // summary for a new approval (prompt rule 16). INVALID_TRANSITION (a summary already closed,
    // or, once order-booking keeps no link URL, a repeat whose link was used, voided or expired)
    // is the same case when the draft is EXPIRED; otherwise its status, as for a draft with no
    // summary waiting. A failed status read keeps the summary.
    if (error instanceof RpcError && error.code === "SUMMARY_CHANGED") {
      return summaryChanged(refType, pending.redraft, ctx);
    }
    if (error instanceof RpcError && error.code === "INVALID_TRANSITION") {
      return pastThisSummary(refType, draftId, pending, ctx);
    }
    // The time taken meanwhile, the store or pro closed, an item gone: this summary can't go ahead
    // as it was. Withdrawn, and the model told what the draft step tells it (prompt rule 19).
    if (error instanceof RpcError) {
      const answer = GONE_AT_YES[refType].get(error.code);
      if (answer !== undefined) return summaryWithdrawn(refType, error.code, answer, pending, ctx);
    }
    throw error;
  }
  // A repeat answered with a link that has under a minute left (until order-booking's own D-164
  // change it answers a repeated key with its stored link, which may have expired): never texted;
  // handled as a summary already past (review M1).
  if (!linkUsable(out.expiresAt, ctx.now)) {
    return pastThisSummary(refType, draftId, pending, ctx);
  }
  const left = Math.round((Date.parse(out.expiresAt) - ctx.now) / 60_000);
  const minutes = Number.isFinite(left) ? Math.max(1, Math.min(120, left)) : 15;
  const url = out.pinLinkUrl ?? out.payLinkUrl;
  if (url === undefined) return fail("unavailable");
  const key = out.pinLinkUrl === undefined ? "confirm.pay_link" : "confirm.pin_link";
  if (pending.ref !== undefined) {
    ctx.routes.push({ refId: draftId, refType, ref: pending.ref });
  }
  rememberRef(ctx.state, draftId, pending);
  const message = fromTemplate(key, ctx.state.locale, {
    url,
    amountCents: pending.totalCents,
    expiresMinutes: minutes,
  });
  ctx.outgoing.push({
    ...message,
    linkButton: { label: ctx.state.locale === "fr" ? "Ouvrir" : "Open", url },
    // A repeat of the confirm call re-mints the link (the earlier URL dies), so the text goes under
    // a key naming this URL: a turn run again sends the new link rather than the gateway dropping
    // it as a repeat of the first (as `show_vault` and `send_setup_link`).
    sendKey: await withUrlDigest(`${ctx.keyBase}:confirm`, url),
  });
  delete ctx.state.pending;
  return { result: { ok: true, status: "link_sent" }, endTurn: true };
}
