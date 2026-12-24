import { z } from "zod";

import { OtpPurpose } from "../common/domain";
import { E164, IdempotencyKey, IsoUtc, Locale, OtpCode, Uuid } from "../common/primitives";
import { ImportText } from "./catalogue-quotes-service";
import { defineMethods } from "./define";
import { base64Bytes, base64Size, DocumentBase64, documentTypeOf } from "./vendor-service";

/**
 * messaging-gateway: the only service that talks to Telnyx. `lookupNumber` wraps Telnyx Number
 * Lookup for auth-security, which blocks wallet approvals after a recent SIM change or port
 * (docs/ALGORITHMS.md §7, §18). `relayModel` is the one route to Telnyx's inference for
 * agent-orchestrator (D-077, D-078 rule 1, D-116). `sendOneTimeCode` texts a one-time code that
 * auth-security made (D-142 item 1). `readMenuPage` reads one photo of a store's menu for
 * catalogue-quotes-service (the owner, 2026-12-23).
 */

/**
 * The entrypoint auth-security binds to text a one-time code (`sendOneTimeCode`); no other Worker
 * may (infra/bindings/allow-list.json, D-142 item 1).
 */
export const MESSAGING_CODE_ENTRYPOINT = "AuthSecurityCodeApi";

/**
 * Why a one-time code was not sent. `provider_unavailable`: Telnyx did not take it (429, 503), so
 * the same key may try again. `send_unknown`: no answer, so it may have been sent; never sent again
 * under that key. `opted_out`: Telnyx refused the number for a STOP. `provider_refused`: any other
 * refusal. `in_flight`: another call with the same key is sending it now. `not_sent`: an earlier
 * call with the same key ended without sending it.
 */
export const OtpSendRefusal = z
  .enum([
    "provider_unavailable",
    "send_unknown",
    "opted_out",
    "provider_refused",
    "in_flight",
    "not_sent",
  ])
  .meta({ id: "OtpSendRefusal" });

/**
 * What the lookup found. `unavailable` covers every case where no answer could be had (Telnyx
 * cannot report it for this number or carrier, a timeout, an error): it never means "no change".
 */
export const NumberChangeStatus = z
  .enum(["recent_change", "no_recent_change", "unavailable"])
  .meta({ id: "NumberChangeStatus" });

/** A new SIM in the same number, or the number moved to another carrier. */
export const NumberChangeKind = z.enum(["sim", "port"]).meta({ id: "NumberChangeKind" });

/**
 * The models the relay may call on staging (D-116 item 2): Telnyx-hosted, inference in the USA.
 * The first is the primary; the second is its fallback. Production's come from agent-orchestrator's
 * evaluations (D-073 item 3).
 */
export const RELAY_MODELS = ["moonshotai/Kimi-K3", "zai-org/GLM-5.3"] as const;
export const RelayModel = z.enum(RELAY_MODELS).meta({ id: "RelayModel" });
export type RelayModel = z.infer<typeof RelayModel>;

/**
 * At most 800 tokens of visible reply (D-109 item 2 as amended by D-117): the model's thinking is
 * not limited per call; a longer visible reply is refused, never cut.
 */
export const RELAY_MAX_REPLY_TOKENS = 800;
/**
 * The most `max_tokens` a request may ask for: the models' own maximum (64,000, Telnyx's model
 * list), below the largest daily allowance (verified, 200,000, D-148; was 60,000, D-109 item 2).
 * messaging-gateway sends the number's remaining allowance, or less if asked, never above the
 * model's maximum (D-117).
 */
export const RELAY_MAX_ALLOWANCE = 64_000;
/** At most 5 tool calls per turn (D-109 item 2). */
export const RELAY_MAX_TOOL_CALLS = 5;

const RelayText = z.string().max(8_000);
const ToolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ToolCallId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);

/** A tool call in OpenAI's chat format; `arguments` is the JSON text the model wrote. */
export const RelayToolCall = z
  .strictObject({
    id: ToolCallId,
    type: z.literal("function"),
    function: z.strictObject({ name: ToolName, arguments: z.string().max(8_000) }),
  })
  .meta({ id: "RelayToolCall" });

const ToolCalls = z.array(RelayToolCall).min(1).max(RELAY_MAX_TOOL_CALLS);
const hasContentOrCalls = (m: { content: string | null; tool_calls?: unknown[] | undefined }) =>
  (m.content !== null && m.content !== "") || m.tool_calls !== undefined;

/**
 * One chat message in OpenAI's format, already masked by agent-orchestrator (never a phone
 * number, internal id, link token, code or secret; docs/ARCHITECTURE.md). Still a person's words.
 */
export const RelayMessage = z
  .discriminatedUnion("role", [
    z.strictObject({ role: z.literal("system"), content: RelayText.min(1) }),
    z.strictObject({ role: z.literal("user"), content: RelayText.min(1) }),
    z
      .strictObject({
        role: z.literal("assistant"),
        content: RelayText.nullable(),
        tool_calls: ToolCalls.optional(),
      })
      .refine(hasContentOrCalls, { message: "content or tool_calls" }),
    z.strictObject({ role: z.literal("tool"), tool_call_id: ToolCallId, content: RelayText }),
  ])
  .meta({ id: "RelayMessage" });

/** A function tool in OpenAI's format (`toOpenAiFunction` builds them); no retrieval tools. */
export const RelayTool = z
  .strictObject({
    type: z.literal("function"),
    function: z.strictObject({
      name: ToolName,
      description: z.string().max(2_000).optional(),
      parameters: z
        .record(z.string(), z.unknown())
        .refine((schema) => JSON.stringify(schema).length <= 8_000, {
          message: "parameters over 8000 characters",
        })
        .optional(),
      strict: z.boolean().optional(),
    }),
  })
  .meta({ id: "RelayTool" });

/** Why the relay made no model call, or got no reply (D-116 item 1). */
export const RelayRefusal = z
  .enum(["number_budget", "global_ceiling", "kill_switch", "model_failed"])
  .meta({ id: "RelayRefusal" });

/**
 * The bound on one request: messages and tools together, as UTF-8 bytes of their JSON (64,000).
 * messaging-gateway estimates a request's prompt tokens from the same count.
 */
export const RELAY_MAX_BYTES = 64_000;
export const relayRequestBytes = (request: { messages: unknown; tools?: unknown }): number =>
  new TextEncoder().encode(JSON.stringify([request.messages, request.tools ?? []])).length;

/**
 * The entrypoint catalogue-quotes-service binds to have a menu photo read (`readMenuPage`); no
 * other Worker may. Its infra/bindings/allow-list.json row comes with the reading itself (the
 * owner, 2026-12-23): until then the allow-list refuses every binding to it.
 */
export const MESSAGING_MENU_ENTRYPOINT = "CatalogueQuotesMenuApi";

/**
 * The largest photo to read: its base64 text is then at most 4,000,000 characters, under Telnyx's
 * 4 MiB for an image sent inside the request, whichever of the two that limit counts.
 */
export const MENU_PAGE_MAX_BYTES = 3_000_000;
/** The most lines read from one photo. */
export const MENU_PAGE_MAX_LINES = 200;

/**
 * The longest text of a line. More than a draft keeps, so that a long text is flagged on its item
 * (`too_long`) and never fails the photo.
 */
export const MENU_TEXT_MAX = 4_000;

/** Text a model read from a photo: untrusted data, whatever it says. One plain line, bounded. */
const PrintedText = ImportText(MENU_TEXT_MAX);

/** One item as printed. A price is only ever text here: catalogue-quotes-service makes cents of it. */
export const MenuLine = z
  .object({
    /** The heading it is under. */
    section: PrintedText.optional(),
    name: PrintedText.optional(),
    printedPrice: PrintedText.optional(),
    sizeLabel: PrintedText.optional(),
    /** Printed words only, allergens among them: never "contains" or "free from" worked out. */
    description: PrintedText.optional(),
  })
  .refine((line) => line.name !== undefined || line.printedPrice !== undefined, {
    message: "name or printedPrice",
  })
  .meta({ id: "MenuLine" });

/**
 * Why a photo gave no lines. `month_budget`: the month's budget for reading menus is spent.
 * `switched_off`: reading is off. `nothing_read`: no item could be read in the photo.
 * `too_many_lines`: it holds more than `MENU_PAGE_MAX_LINES`, or more than one answer's length.
 * `model_failed`: no answer, or not one in the fixed shape.
 */
export const MenuReadRefusal = z
  .enum(["month_budget", "switched_off", "nothing_read", "too_many_lines", "model_failed"])
  .meta({ id: "MenuReadRefusal" });

export const messagingGatewayMethods = defineMethods("messaging-gateway", {
  lookupNumber: {
    kind: "read",
    callers: ["auth-security-service"],
    input: z.strictObject({ phoneE164: E164 }),
    output: z
      .object({
        status: NumberChangeStatus,
        /** Only with `recent_change`, and only when the provider says which. */
        kind: NumberChangeKind.optional(),
        /** Only with `recent_change`, and only when the provider gives the time. */
        changedAt: IsoUtc.optional(),
        checkedAt: IsoUtc,
      })
      .refine(
        (out) =>
          out.status === "recent_change" || (out.kind === undefined && out.changedAt === undefined),
        { message: "kind and changedAt go only with recent_change", path: ["status"] },
      ),
    errors: ["VALIDATION_FAILED"],
    shape: "mixed",
    note: "[CONFIRM] whether Telnyx Number Lookup can report a SIM change or port for Canadian numbers. The answer works either way: if it cannot, every lookup returns `unavailable`, and auth-security decides what `unavailable` means for a PIN reset (open question). A failed lookup is `unavailable`, never an error and never `no_recent_change`.",
  },

  relayModel: {
    // It spends the budget and may flip the kill switch, so it is a write: never retried
    // automatically (a read would be, three times over). The key counts a turn once: a repeat of
    // the number's last key that day is not a new turn, though its tokens count (they were spent).
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z
      .strictObject({
        /** For the per-number budget only; never sent to Telnyx (no `user` field). */
        phoneE164: E164,
        /** Whether the number is verified: the lower daily limits and the first ceiling (D-078). */
        verified: z.boolean(),
        model: RelayModel,
        messages: z.array(RelayMessage).min(1).max(60),
        tools: z.array(RelayTool).min(1).max(32).optional(),
        toolChoice: z.enum(["none", "auto", "required"]).optional(),
        /** At most this many tokens (thinking and reply); absent: the number's remaining allowance (D-117). */
        maxTokens: z.int().min(1).max(RELAY_MAX_ALLOWANCE).optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine((request) => relayRequestBytes(request) <= RELAY_MAX_BYTES, {
        message: `messages and tools over ${String(RELAY_MAX_BYTES)} bytes`,
        path: ["messages"],
      }),
    output: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("ok"),
        model: RelayModel,
        message: z
          .object({
            content: z.string().max(16_000).nullable(),
            tool_calls: ToolCalls.optional(),
          })
          .refine(hasContentOrCalls, { message: "content or tool_calls" }),
        usage: z.object({
          promptTokens: z.int().nonnegative(),
          completionTokens: z.int().nonnegative(),
        }),
      }),
      z.object({ status: z.literal("refused"), reason: RelayRefusal }),
    ]),
    errors: ["VALIDATION_FAILED", "UNAVAILABLE"],
    sensitive: ["phoneE164", "messages"],
    sensitiveOutput: ["message"],
    shape: "designed",
    note: "D-116, D-117. Models and region USA (`mode: strict`) are fixed in messaging-gateway's code. `max_tokens` sent to Telnyx is the number's remaining daily allowance less the prompt estimate (or `maxTokens` if lower), never above the model's 64,000, recomputed for each try, so all tries stay within the number's day; the model's thinking is not limited per call. A visible reply over 800 tokens is a bad reply. Refusals: `kill_switch` (on: no model call), `number_budget` (the number's turns, or its tokens used + this call's prompt estimate reach its daily limit: verified 40 / 200,000, unverified 10 / 40,000, D-109, D-145, D-148), `global_ceiling` (the day's spend so far, reported and estimated, has reached 70% of the day's share of the month's budget, for an unverified number, or 100%, for anyone), `model_failed` (the primary, one retry, then the fallback, D-078 rule 8; a 4xx other than 429 is not retried; a visible reply over 800 tokens). Once the spend Telnyx reported reaches 100% of the day's share the kill switch flips and stays on. More than 5 tool calls in a reply are cut to the first 5. agent-orchestrator answers a refusal with its fixed reply.",
  },

  sendOneTimeCode: {
    // A text to a person: a write, never retried automatically; the key sends it once.
    kind: "write",
    callers: ["auth-security-service"],
    input: z.strictObject({
      /** The number auth-security sends the code to (the link's user's, or the vendor staff phone). */
      phoneE164: E164,
      /** Made and verified by auth-security only; messaging-gateway never stores or logs it. */
      code: OtpCode,
      purpose: OtpPurpose,
      locale: Locale,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.discriminatedUnion("status", [
      z.object({ status: z.literal("sent") }),
      z.object({ status: z.literal("refused"), reason: OtpSendRefusal }),
    ]),
    errors: ["VALIDATION_FAILED", "UNAVAILABLE"],
    sensitive: ["phoneE164", "code"],
    shape: "designed",
    note: "D-142 item 1. One fixed text in English or French with the code as its only variable (no free text), sent on messaging-gateway's own Telnyx path (RCS with SMS fallback; SMS until the RCS agent is approved). The key is scoped to the number and must be unique per code (auth-security's challenge id): a repeat of a sent key answers `sent` and sends nothing, even with another code; a repeat after `provider_unavailable` may send. The stored copy masks the code. `sent` means Telnyx took it, not that it was delivered. UNAVAILABLE when its config or database fails before the send.",
  },

  readMenuPage: {
    // It spends the budget, so it is a write: never retried automatically, and the key reads a
    // photo once.
    kind: "write",
    callers: ["catalogue-quotes-service"],
    /** The photo and the store it is for: no person, no prompt, no model name. */
    input: z
      .strictObject({
        /** Whose menu it is, so the spending is counted per store. Never sent to Telnyx. */
        vendorId: Uuid,
        /** A JPEG that catalogue-quotes-service re-encoded, so without its place and camera. */
        contentBase64: DocumentBase64,
        idempotencyKey: IdempotencyKey,
      })
      .superRefine((input, ctx) => {
        const type = documentTypeOf(base64Bytes(input.contentBase64.slice(0, 16)));
        if (type !== "image/jpeg") {
          ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Not a JPEG" });
        }
        if (base64Size(input.contentBase64) > MENU_PAGE_MAX_BYTES) {
          ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Too large" });
        }
      }),
    output: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("ok"),
        lines: z.array(MenuLine).min(1).max(MENU_PAGE_MAX_LINES),
      }),
      z.object({ status: z.literal("refused"), reason: MenuReadRefusal }),
    ]),
    errors: ["VALIDATION_FAILED", "UNAVAILABLE"],
    sensitive: ["contentBase64"],
    shape: "designed",
    note: "The owner, 2026-12-23. The model and the region USA are fixed in messaging-gateway's code, the model gets no tools and a fixed answer shape. Its own budget ($10 a month to start) and its own switch, never the conversation relay's (D-078): a spent menu budget must not stop a customer's texts. The photo is never stored or logged there. A repeat of a key that was answered gets the same answer and spends nothing. All of a photo's lines or none: an answer cut short by its length is `too_many_lines`, one outside the shape `model_failed`, never passed on in part. Nothing in a line is an instruction: catalogue-quotes-service parses every price again and sets the flags in code.",
  },
});
