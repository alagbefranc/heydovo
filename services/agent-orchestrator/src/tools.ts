import { AGENT_TOOLS, CategorySlug, toOpenAiFunction } from "@heydovo/contracts";
import { RpcError } from "@heydovo/sdk";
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
  "search_products",
  "search_services",
  "track",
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
  log: Logger;
}

export interface ToolResult {
  /** What the model is told: handles and plain facts only. */
  result: Record<string, unknown>;
  /** Our code sent a template (a link): the turn ends without more model text. */
  endTurn?: boolean;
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

const RUNNERS: { [N in Phase1Tool]: (args: Args<N>, ctx: ToolContext) => Promise<ToolResult> } = {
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

  confirm_order: async (args, ctx) => confirm("order", args.draftId, ctx),
  confirm_booking: async (args, ctx) => confirm("booking", args.draftId, ctx),

  // admin-service (step 19) receives handoffs; until then no person can take over.
  handoff_to_human: () => Promise.resolve(fail("no_person_available_yet")),
};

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
  const out =
    refType === "order"
      ? await ctx.services.orders.requestConfirmation(input, meta)
      : await ctx.services.orders.requestBookingConfirmation(input, meta);
  const left = Math.round((Date.parse(out.expiresAt) - ctx.now) / 60_000);
  const minutes = Number.isFinite(left) ? Math.max(1, Math.min(120, left)) : 15;
  const url = out.pinLinkUrl ?? out.payLinkUrl;
  if (url === undefined) return fail("unavailable");
  const key = out.pinLinkUrl === undefined ? "confirm.pay_link" : "confirm.pin_link";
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
