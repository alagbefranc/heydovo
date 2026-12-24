import {
  ERROR_CODES,
  messagingGatewayMethods,
  RELAY_MAX_REPLY_TOKENS,
  RELAY_MAX_TOOL_CALLS,
  relayRequestBytes,
  RpcMeta,
} from "@heydovo/contracts";
import type { RelayModel } from "@heydovo/contracts";
import type { z } from "zod";

import type { Alerter } from "./alerts";
import { AppError } from "./lib/errors";
import type { Logger } from "./lib/logger";
import { TELNYX_API } from "./telnyx-send";
import type { Fetch } from "./telnyx-send";
import { phoneHash } from "./webhook";

/**
 * `relayModel` (packages/contracts, agent-orchestrator only; D-077, D-078 rules 1, 2 and 8, D-116):
 * the one route to Telnyx's inference. Telnyx's OpenAI-compatible `POST /v2/ai/openai/chat/
 * completions` by fetch (no SDK), as the samples `run-llm-inference-nodejs` (fetch, bearer key)
 * and `multi-model-inference-switcher` (a fixed model list) do, with Telnyx's API reference for the
 * body (`region`, `mode`, `tools`, `tool_choice`, `max_tokens`) and `ai-gateway-tenant-meter` for
 * the budget pattern (spend from usage, warn once per period, stop at 100%). Our rules win
 * (D-109 item 3): no `user` field or any id is sent; the number is only a keyed hash here.
 *
 * Fixed in code: the two staging models (Kimi-K3, falling back to GLM-5.3, D-116 item 2), region
 * USA with `mode: strict` (D-110 item 4: a request is refused rather than served elsewhere), at
 * most 5 tool calls (more are cut: the orchestrator runs the first 5 and the model sees only their
 * results). The model's thinking is not limited per call (D-117): `max_tokens` is the number's
 * remaining daily allowance less the prompt estimate (or the request's `maxTokens` if lower,
 * capped at the model's maximum), recomputed for each try from what the earlier tries were
 * charged, so all tries together stay within the number's day. The visible reply is held to 800
 * tokens: Telnyx's `reasoning_tokens` taken from the completion when reported, else estimated from
 * its UTF-8 bytes / 3; over 800 is a bad reply. `finish_reason: "length"` is a bad reply too (no
 * truncated text or tool call JSON is passed on).
 *
 * The prompt estimate: UTF-8 bytes of its messages and tools / 3, rounded up. Bytes, not
 * characters: UTF-8 bytes are never fewer than characters, so French accents count more, and
 * tokenizers average about 4 bytes a token on English, so /3 overestimates; an estimate, not a bound.
 *
 * Order: the kill switch (on: refused, nothing counted, no call) → the day's spend so far (D-109
 * item 2): Telnyx's reported spend at 100% of the day's share of the month's $50 flips the kill
 * switch (persisted); reported + estimated at 100% refuses everyone (`global_ceiling`, not
 * persisted), at 70% unverified numbers; so an outage's estimates cannot latch the kill switch →
 * the number's turn, reserved atomically (D-109: verified 40 turns / 200,000 tokens a UTC day,
 * D-148, unverified 10 / 40,000, D-145), refused once its tokens used + this call's prompt estimate reach the
 * limit; a global refusal burns no turn → the model: the asked model, one retry, then GLM-5.3 once
 * if Kimi-K3 was asked (D-078 rule 8) → `model_failed`.
 *
 * Each try is counted before it is made (`hold`): its prompt estimate + min(its `max_tokens`,
 * 3,000), as an estimate. When that cannot be written the call is not made and the answer is
 * UNAVAILABLE: a limit that cannot see its spending stops. After the try it is corrected
 * (`settle`), and the next try's `max_tokens` is recomputed from what it was charged; when only
 * that fails the reply is still returned and the estimate stays counted. A held estimate counts
 * toward the ceilings while the call runs, never toward the kill switch or the warnings.
 *
 * What a try is charged: a 4xx other than 429 nothing, and it is not tried again; with Telnyx's usage, reported; a 5xx, a
 * 429 or a lost connection (the model most likely never ran) its prompt estimate at the input
 * price, estimated; a timeout or a 200 without usage or not JSON (it may have run) its prompt
 * estimate + min(its `max_tokens`, 3,000: 30 s at an assumed 100 tokens a second [CONFIRM:
 * measured at the live check]) at the input and output prices, estimated. Then the month's
 * 50% and 80% warnings (reported + estimated), each logged once here and emailed to the owner by
 * the runaway watch (src/watch.ts). Each try has 30 s, all 75 s.
 * Logs: outcome, model, try, token counts, reason, HTTP status. Never the number, a prompt or a
 * reply, or Telnyx's body (it can echo the prompt).
 */

const KIMI: RelayModel = "moonshotai/Kimi-K3";
const GLM: RelayModel = "zai-org/GLM-5.3";
const FALLBACK: Partial<Record<RelayModel, RelayModel>> = { [KIMI]: GLM };
const REGION = "USA";
const TIMEOUT_MS = 30_000;
const DEADLINE_MS = 75_000;
/**
 * The most a timed-out or unreported try is charged in completion tokens: 30 s at an assumed
 * 100 tokens a second [CONFIRM: measured at the live check].
 */
const TIMEOUT_TOKEN_CAP = 3_000;
/**
 * The most completion tokens each model accepts (Telnyx's model list, read 2026-12-03: Kimi-K3
 * 64,000; GLM-5.3 null, so the same 64,000). D-117 sends the number's remaining allowance, capped
 * here: a verified number's 200,000 a day (D-148) is more than one call may ask for.
 */
const MODEL_MAX_TOKENS: Record<RelayModel, number> = { [KIMI]: 64_000, [GLM]: 64_000 };
const CHAT_URL = `${TELNYX_API}/ai/openai/chat/completions`;

/** D-109 item 2 [stand-in: "adjustable in settings"; the settings KV is not bound here yet]. */
const LIMITS = {
  verified: { turns: 40, tokens: 200_000 }, // D-148 (was 60,000, D-109 item 2)
  unverified: { turns: 10, tokens: 40_000 }, // D-145 (was 15,000, D-109 item 2)
} as const;
/** Staging's $50 a month (D-060 item 7, D-078 rule 2), in micro-USD [stand-in, as LIMITS]. */
export const MONTHLY_BUDGET = 50_000_000;
/** The first ceiling, 70% of the day's share (D-109 item 2), as a ratio of tenths. */
const FIRST_CEILING_TENTHS = 7;
const ALERT_PERCENTS = [50, 80] as const;

/**
 * Micro-USD per million tokens, input (uncached) and output: Telnyx's price list
 * (telnyx.com/pricing/inference-api, Default tier, read 2026-12-03). Cached input is cheaper; it
 * is counted at the full price, so spend is never under-counted.
 */
const PRICES: Record<RelayModel, { input: number; output: number }> = {
  [KIMI]: { input: 2_700_000, output: 13_500_000 },
  [GLM]: { input: 1_250_000, output: 4_000_000 },
};

export type RelayInput = z.input<typeof messagingGatewayMethods.relayModel.input>;
type Input = z.output<typeof messagingGatewayMethods.relayModel.input>;
type Output = z.output<typeof messagingGatewayMethods.relayModel.output>;
type Message = Extract<Output, { status: "ok" }>["message"];
type Reason = Extract<Output, { status: "refused" }>["reason"];

/** The relay's tables in schema `messaging` (src/db.ts; migration 0023). */
export interface RelayStore {
  killSwitchOn(): Promise<boolean>;
  /**
   * One more turn for the number that day, if under its turn limit and its tokens used are at most
   * `tokenRoom` (the limit less this call's prompt estimate, less one); a repeat of its last key is
   * not a new turn. The tokens it has used, or undefined when refused.
   */
  reserveTurn(
    hash: string,
    day: string,
    key: string,
    maxTurns: number,
    tokenRoom: number,
  ): Promise<number | undefined>;
  /** The day's spend, micro-USD: reported by Telnyx, and estimated for tries with no usage. */
  daySpend(day: string): Promise<{ reported: number; estimated: number }>;
  /** Counts the most a try may cost, before it is made: tokens to the number, spend estimated. */
  hold(hash: string, day: string, tokens: number, microUsd: number): Promise<void>;
  /**
   * Corrects a held try to what it cost: the differences in the number's tokens and the day's
   * reported and estimated spend; the day's reported total and the month's total (both kinds) after.
   */
  settle(
    hash: string,
    day: string,
    tokens: number,
    reportedMicroUsd: number,
    estimatedMicroUsd: number,
    monthStart: string,
    nextMonth: string,
  ): Promise<{ day: number; month: number }>;
  /** True when this call set it (each flag is set once). */
  setFlag(key: string, at: Date, reason: string): Promise<boolean>;
}

export interface RelayDeps {
  apiKey: string;
  fetch: Fetch;
  now: () => number;
  store: RelayStore;
  /** OPT_OUT_HASH_KEY: the number is kept as the same keyed hash as an opt-out (§22). */
  hashKey: string;
  log: Logger;
  /** One alert record for ops-monitor when this call sets the kill switch (D-118 item 2). */
  alert: Alerter;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The UTC day, the first day of its month and of the next, as YYYY-MM-DD, and the day's share. */
export function calendar(now: number) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return {
    day: iso(now),
    month: iso(Date.UTC(y, m, 1)).slice(0, 7),
    monthStart: iso(Date.UTC(y, m, 1)),
    nextMonth: iso(Date.UTC(y, m + 1, 1)),
    share: Math.floor(MONTHLY_BUDGET / days),
  };
}

const cost = (model: RelayModel, prompt: number, completion: number) =>
  Math.ceil((prompt * PRICES[model].input + completion * PRICES[model].output) / 1_000_000);

type Try =
  | { kind: "ok"; message: Message; prompt: number; completion: number; reported: true }
  /** Billed, or maybe billed: its tokens are recorded, reported or estimated. */
  | {
      kind: "failed";
      reason: string;
      prompt: number;
      completion: number;
      reported: boolean;
      httpStatus?: number;
    }
  /** Refused by Telnyx (a 4xx other than 429): nothing billed, no other try. */
  | { kind: "refused"; httpStatus: number };

const messageSchema = messagingGatewayMethods.relayModel.output.options[0].shape.message;

/** Telnyx's assistant message as ours: content and at most 5 tool calls, nothing else. */
function readMessage(raw: unknown): Message | undefined {
  if (!isRecord(raw)) return undefined;
  const calls = Array.isArray(raw["tool_calls"]) ? raw["tool_calls"] : [];
  const toolCalls = calls.slice(0, RELAY_MAX_TOOL_CALLS).map((call: unknown) => {
    const fn = isRecord(call) && isRecord(call["function"]) ? call["function"] : {};
    return {
      id: isRecord(call) ? call["id"] : undefined,
      type: isRecord(call) ? call["type"] : undefined,
      function: { name: fn["name"], arguments: fn["arguments"] },
    };
  });
  const parsed = messageSchema.safeParse({
    content: raw["content"] ?? null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

/** The visible reply's tokens, estimated as the prompt is: UTF-8 bytes / 3, rounded up. */
function visibleEstimate(message: Message): number {
  const text = [
    message.content ?? "",
    ...(message.tool_calls ?? []).map((c) => c.function.name + c.function.arguments),
  ].join("");
  return Math.ceil(new TextEncoder().encode(text).length / 3);
}

async function callModel(
  deps: RelayDeps,
  input: Input,
  model: RelayModel,
  promptEstimate: number,
  maxTokens: number,
  timeoutMs: number,
): Promise<Try> {
  const body = JSON.stringify({
    model,
    messages: input.messages,
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.toolChoice === undefined ? {} : { tool_choice: input.toolChoice }),
    max_tokens: maxTokens,
    region: REGION,
    mode: "strict",
    stream: false,
  });
  const estimated = (reason: string, completion: number, httpStatus?: number): Try => ({
    kind: "failed",
    reason,
    prompt: promptEstimate,
    completion,
    reported: false,
    ...(httpStatus === undefined ? {} : { httpStatus }),
  });
  let response: Response;
  try {
    response = await deps.fetch(CHAT_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${deps.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // Sent and no answer in time: it may have run; otherwise the model most likely never ran.
    return error instanceof Error && error.name === "TimeoutError"
      ? estimated("timeout", Math.min(maxTokens, TIMEOUT_TOKEN_CAP))
      : estimated("network", 0);
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    // A 5xx or 429: the model most likely never ran; the prompt estimate only, then the next try.
    if (response.status >= 500 || response.status === 429)
      return estimated("http", 0, response.status);
    return { kind: "refused", httpStatus: response.status };
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    // The model ran and nothing says how much: its ceiling, as an estimate.
    return estimated("malformed", Math.min(maxTokens, TIMEOUT_TOKEN_CAP), 200);
  }
  const usage = isRecord(json) ? json["usage"] : undefined;
  const prompt = isRecord(usage) ? usage["prompt_tokens"] : undefined;
  const completion = isRecord(usage) ? usage["completion_tokens"] : undefined;
  if (!isCount(prompt) || !isCount(completion))
    return estimated("no_usage", Math.min(maxTokens, TIMEOUT_TOKEN_CAP), 200);
  const choices = isRecord(json) ? json["choices"] : undefined;
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const message = readMessage(isRecord(first) ? first["message"] : undefined);
  const cut = isRecord(first) && first["finish_reason"] === "length";
  const details = isRecord(usage) ? usage["completion_tokens_details"] : undefined;
  const reasoning = isRecord(details) ? details["reasoning_tokens"] : undefined;
  if (
    message === undefined ||
    cut ||
    (isCount(reasoning) && reasoning <= completion
      ? completion - reasoning
      : visibleEstimate(message)) > RELAY_MAX_REPLY_TOKENS
  )
    return { kind: "failed", reason: "bad_reply", prompt, completion, reported: true };
  return { kind: "ok", message, prompt, completion, reported: true };
}

export async function relayModel(deps: RelayDeps, input: Input): Promise<Output> {
  const refuse = (reason: Reason): Output => {
    deps.log.info("relay", { outcome: "refused", reason });
    return { status: "refused", reason };
  };
  const cal = calendar(deps.now());

  if (await deps.store.killSwitchOn()) return refuse("kill_switch");

  const fallback = FALLBACK[input.model];
  const models = [input.model, input.model, ...(fallback === undefined ? [] : [fallback])];
  const limits = input.verified ? LIMITS.verified : LIMITS.unverified;
  const promptEstimate = Math.ceil(relayRequestBytes(input) / 3);
  const flipAt = async (reportedDay: number) => {
    if (reportedDay < cal.share) return false;
    if (await deps.store.setFlag("kill_switch", new Date(deps.now()), "global_ceiling")) {
      deps.log.warn("relay_kill_switch_on", { reason: "global_ceiling" });
      await deps.alert({ kind: "kill_switch_on", reason: "global_ceiling" });
    }
    return true;
  };
  const spent = await deps.store.daySpend(cal.day);
  if (await flipAt(spent.reported)) return refuse("kill_switch");
  // Spend so far only (D-109 item 2): estimates count here, never toward the kill switch.
  const total = spent.reported + spent.estimated;
  if (total >= cal.share) return refuse("global_ceiling");
  if (!input.verified && total * 10 >= cal.share * FIRST_CEILING_TENTHS)
    return refuse("global_ceiling");

  const hash = await phoneHash(deps.hashKey, input.phoneE164);
  const room = limits.tokens - promptEstimate - 1;
  const reserved =
    room < 0
      ? undefined
      : await deps.store.reserveTurn(hash, cal.day, input.idempotencyKey, limits.turns, room);
  if (reserved === undefined) return refuse("number_budget");
  let used = reserved;

  const deadline = deps.now() + DEADLINE_MS;
  for (const [n, model] of models.entries()) {
    const left = deadline - deps.now();
    const maxTokens = Math.min(
      input.maxTokens ?? MODEL_MAX_TOKENS[model],
      MODEL_MAX_TOKENS[model],
      limits.tokens - used - promptEstimate,
    );
    if (left <= 0 || maxTokens < 1) break;
    // Counted before it is made: a call whose cost cannot be written is not made (this throws).
    const heldCompletion = Math.min(maxTokens, TIMEOUT_TOKEN_CAP);
    const held = {
      tokens: promptEstimate + heldCompletion,
      microUsd: cost(model, promptEstimate, heldCompletion),
    };
    await deps.store.hold(hash, cal.day, held.tokens, held.microUsd);
    const result = await callModel(
      deps,
      input,
      model,
      promptEstimate,
      maxTokens,
      Math.min(TIMEOUT_MS, left),
    );
    // Refused by Telnyx: nothing billed, the whole estimate goes back.
    const billed =
      result.kind === "refused"
        ? { tokens: 0, microUsd: 0, reported: false }
        : {
            tokens: result.prompt + result.completion,
            microUsd: cost(model, result.prompt, result.completion),
            reported: result.reported,
          };
    used += billed.tokens;
    try {
      const totals = await deps.store.settle(
        hash,
        cal.day,
        billed.tokens - held.tokens,
        billed.reported ? billed.microUsd : 0,
        (billed.reported ? 0 : billed.microUsd) - held.microUsd,
        cal.monthStart,
        cal.nextMonth,
      );
      await flipAt(totals.day);
      for (const percent of ALERT_PERCENTS) {
        if (
          totals.month * 100 >= MONTHLY_BUDGET * percent &&
          (await deps.store.setFlag(
            `alert_${String(percent)}:${cal.month}`,
            new Date(deps.now()),
            "budget_alert",
          ))
        )
          deps.log.warn("relay_budget_alert", { percent });
      }
    } catch (error) {
      // The tokens were spent: the reply is still returned, and the estimate stays counted.
      deps.log.error("relay_record_failed", { errorType: (error as Error).name });
    }
    if (result.kind === "ok") {
      deps.log.info("relay", {
        outcome: "ok",
        model,
        try: n + 1,
        usageIn: result.prompt,
        usageOut: result.completion,
      });
      return {
        status: "ok",
        model,
        message: result.message,
        usage: { promptTokens: result.prompt, completionTokens: result.completion },
      };
    }
    deps.log.warn("relay_try_failed", {
      model,
      try: n + 1,
      reason: result.kind === "refused" ? "http" : result.reason,
      httpStatus: result.httpStatus,
    });
    if (result.kind === "refused") break;
  }
  return refuse("model_failed");
}

const fail = (code: "VALIDATION_FAILED" | "UNAVAILABLE", message: string) =>
  new AppError(code, ERROR_CODES[code], message);

/**
 * The RPC call as packages/sdk sends it, `(input, meta)`, both checked against the contract
 * (VALIDATION_FAILED). Without a valid config, or when the database fails before a model call,
 * UNAVAILABLE: no model call is made without the budgets.
 */
export async function relayRpc(
  input: unknown,
  meta: unknown,
  deps: (correlationId: string) => RelayDeps | undefined,
): Promise<Output> {
  const parsedMeta = RpcMeta.safeParse(meta);
  const parsed = messagingGatewayMethods.relayModel.input.safeParse(input);
  if (!parsedMeta.success || !parsed.success) throw fail("VALIDATION_FAILED", "Invalid request");
  const d = deps(parsedMeta.data.correlationId);
  if (d === undefined) throw fail("UNAVAILABLE", "Unavailable");
  try {
    return await relayModel(d, parsed.data);
  } catch (error) {
    d.log.error("relay_unavailable", { errorType: (error as Error).name });
    throw fail("UNAVAILABLE", "Unavailable");
  }
}
