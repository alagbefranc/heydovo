import { AGENT_TOOLS, CategorySlug, toOpenAiFunction } from "@heydovo/contracts";
import { normalize, RpcError } from "@heydovo/sdk";
import type { IncomingMessage } from "@heydovo/sdk";

import { checkConsent } from "./consent";
import type { Logger } from "./lib/logger";
import { fromTemplate } from "./messages";
import type { Outgoing } from "./messages";
import type { Services } from "./services";
import { handleFor, idFor } from "./state";
import type { ConversationState } from "./state";
import type { RelayTool, UserProfile } from "./types";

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
  "search_products",
  "search_services",
  "track",
  "cancel",
  "confirm_order",
  "confirm_booking",
  "handoff_to_human",
] as const;
export type Phase1Tool = (typeof PHASE1_TOOLS)[number];

export const relayTools = (): RelayTool[] =>
  PHASE1_TOOLS.map((name) => ({ type: "function", function: toOpenAiFunction(AGENT_TOOLS[name]) }));

export interface ToolContext {
  state: ConversationState;
  services: Services;
  now: number;
  correlationId: string;
  /** Idempotency keys for this turn's writes start with it (from the inbound message id). */
  keyBase: string;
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

const fail = (error: string): ToolResult => ({ result: { ok: false, error } });

/** Handles in the model's arguments → ids, per tool. A field it does not know stays as written. */
const HANDLE_FIELDS: Partial<Record<Phase1Tool, Record<string, string>>> = {
  confirm_order: { draftId: "draft" },
  confirm_booking: { draftId: "draft" },
};

function mapHandles(
  name: Phase1Tool,
  args: Record<string, unknown>,
  state: ConversationState,
): Record<string, unknown> | undefined {
  const fields = HANDLE_FIELDS[name] ?? {};
  const out = { ...args };
  for (const [field, prefix] of Object.entries(fields)) {
    const id = idFor(state, prefix, args[field]);
    if (id === undefined) return undefined;
    out[field] = id;
  }
  return out;
}

const isTool = (name: string): name is Phase1Tool =>
  (PHASE1_TOOLS as readonly string[]).includes(name);

export async function runTool(
  name: string,
  rawArgs: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!isTool(name)) return fail("unknown_tool");
  let args: unknown;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return fail("invalid_arguments");
  }
  if (args === null || typeof args !== "object" || Array.isArray(args))
    return fail("invalid_arguments");
  // The model never sees a summary hash; our code fills it from the summary it sent.
  if (name === "confirm_order" || name === "confirm_booking") {
    (args as Record<string, unknown>)["summaryHash"] =
      ctx.state.pending?.summaryHash ?? "0".repeat(64);
  }
  const mapped = mapHandles(name, args as Record<string, unknown>, ctx.state);
  if (mapped === undefined) return fail("unknown_reference");
  const parsed = AGENT_TOOLS[name].input.safeParse(mapped);
  if (!parsed.success) return fail("invalid_arguments");
  try {
    return await RUNNERS[name](parsed.data as never, ctx);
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
    if (
      error instanceof RpcError &&
      ["SUMMARY_CHANGED", "INVALID_TRANSITION", "NOT_FOUND"].includes(error.code)
    ) {
      delete ctx.state.pending;
      return fail("summary_expired");
    }
    throw error;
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
  return { result: { ok: true, status: "summary_sent_again" }, endTurn: true };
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
    });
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
        items: out.items.map((hit) => ({
          item: handleFor(ctx.state, "item", hit.productId),
          store: handleFor(ctx.state, "store", hit.vendorId),
          storeName: hit.vendorName,
          name: hit.name,
          size: hit.sizeLabel ?? null,
          price: dollars(hit.priceCents),
          inStock: hit.inStock,
          distanceKm: Math.round(hit.distanceM / 100) / 10,
          etaMinutes: hit.etaMinutes ?? null,
        })),
      },
    };
  },

  async search_services(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.catalogue === undefined) return fail("unavailable");
    const point = await homePoint(ctx, profile.userId);
    if (point === undefined) return fail("no_address");
    const category = CategorySlug.safeParse(args.category);
    const out = await ctx.services.catalogue.searchServices(
      {
        need: args.need,
        ...(category.success ? { category: category.data } : {}),
        userPoint: point,
        at: args.at ?? new Date(ctx.now).toISOString(),
        emergency: args.emergency,
      },
      { correlationId: ctx.correlationId },
    );
    return {
      result: {
        ok: true,
        pros: out.items.map((hit) => ({
          service: handleFor(ctx.state, "service", hit.serviceId),
          pro: handleFor(ctx.state, "pro", hit.vendorId),
          proName: hit.vendorName,
          name: hit.name,
          calloutFee: dollars(hit.calloutFeeCents),
          arrivesAt: hit.arrivalAt ?? null,
          rating: hit.rating ?? null,
        })),
      },
    };
  },

  async track(args, ctx) {
    const profile = await verified(ctx);
    if (!isProfile(profile)) return profile;
    if (ctx.services.orders === undefined) return fail("unavailable");
    // order-booking has no "latest order" lookup; the customer's ref is needed.
    if (args.ref === null) return fail("ref_needed");
    const out = await ctx.services.orders.getStatus(
      { ref: args.ref, userId: profile.userId },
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
    // Only works out the refund (confirm: false); nothing is cancelled here.
    const quote = await ctx.services.orders.cancel(
      {
        refId: status.refId,
        by: "user",
        reason: args.reason ?? "customer asked",
        confirm: false,
        idempotencyKey: `${ctx.keyBase}:cancel_quote`,
      },
      meta,
    );
    const paidCents = quote.refundCents + quote.keptCents;
    if (paidCents <= 0) return fail("nothing_paid");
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
    return fail("no_summary_for_this_draft");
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
  const input = {
    draftId,
    summaryHash: pending.summaryHash,
    idempotencyKey: `${ctx.keyBase}:confirm`,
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
    throw error;
  }
  const left = Math.round((Date.parse(out.expiresAt) - ctx.now) / 60_000);
  const minutes = Number.isFinite(left) ? Math.max(1, Math.min(120, left)) : 15;
  const url = out.pinLinkUrl ?? out.payLinkUrl;
  if (url === undefined) return fail("unavailable");
  const key = out.pinLinkUrl === undefined ? "confirm.pay_link" : "confirm.pin_link";
  if (pending.ref !== undefined) {
    ctx.routes.push({ refId: draftId, refType, ref: pending.ref });
  }
  const message = fromTemplate(key, ctx.state.locale, {
    url,
    amountCents: pending.totalCents,
    expiresMinutes: minutes,
  });
  ctx.outgoing.push({
    ...message,
    linkButton: { label: ctx.state.locale === "fr" ? "Ouvrir" : "Open", url },
  });
  delete ctx.state.pending;
  return { result: { ok: true, status: "link_sent" }, endTurn: true };
}
