import type { messagingGatewayMethods } from "../../../src/rpc/messaging-gateway";
import { sample } from "../sample";
import type { RpcFixtures } from "../types";

const relayCall = {
  id: "call_0193a5b0",
  type: "function" as const,
  function: { name: "search_products", arguments: '{"query":"injera"}' },
};
const relayTool = {
  type: "function" as const,
  function: {
    name: "search_products",
    description: "Search the catalogue.",
    parameters: { type: "object", properties: { query: { type: "string" } } },
  },
};
const bigTool = {
  type: "function" as const,
  function: { name: "big", parameters: { description: "x".repeat(7_900) } },
};
const relayInput = {
  phoneE164: sample.phone,
  verified: true,
  model: "moonshotai/Kimi-K3" as const,
  messages: [
    { role: "system" as const, content: "You are Dovo." },
    { role: "user" as const, content: "my pin is [REDACTED], I want injera" },
  ],
  idempotencyKey: sample.idempotencyKey,
};

/** The first bytes of a JPEG, enough for the type check. */
const JPEG = "/9j/4AAQSkZJRgABAQ==";
const menuPage = {
  vendorId: sample.vendorId,
  contentBase64: JPEG,
  idempotencyKey: sample.idempotencyKey,
};
const menuLine = {
  section: "Plats",
  name: "Poulet DG",
  printedPrice: "18,50 $",
  sizeLabel: "pour 2",
  description: "Contient des arachides",
};

export const messagingGatewayRpcFixtures: RpcFixtures<typeof messagingGatewayMethods> = {
  lookupNumber: {
    input: {
      valid: [{ phoneE164: sample.phone }],
      invalid: [{}, { phoneE164: "416-555-0121" }, { userId: sample.userId }],
    },
    output: {
      valid: [
        { status: "recent_change", kind: "sim", changedAt: sample.time, checkedAt: sample.later },
        { status: "recent_change", checkedAt: sample.later },
        { status: "no_recent_change", checkedAt: sample.later },
        { status: "unavailable", checkedAt: sample.later },
      ],
      invalid: [
        { status: "unavailable", kind: "port", checkedAt: sample.later },
        { status: "no_recent_change", changedAt: sample.time, checkedAt: sample.later },
        { status: "unknown", checkedAt: sample.later },
        { status: "recent_change", kind: "esim", checkedAt: sample.later },
        { status: "no_recent_change" },
      ],
    },
  },
  relayModel: {
    input: {
      valid: [
        relayInput,
        {
          ...relayInput,
          verified: false,
          model: "zai-org/GLM-5.3",
          maxTokens: 4_000,
          toolChoice: "auto",
          tools: [relayTool],
          messages: [
            ...relayInput.messages,
            { role: "assistant", content: null, tool_calls: [relayCall] },
            { role: "tool", tool_call_id: relayCall.id, content: '{"results":[]}' },
          ],
        },
      ],
      invalid: [
        {},
        // A model not fixed in code (D-116), max_tokens above the models' maximum, 64,000 (D-117, D-148).
        { ...relayInput, model: "meta-llama/Llama-3.3-70B-Instruct" },
        { ...relayInput, maxTokens: 64_001 },
        { ...relayInput, maxTokens: 0 },
        // Nothing else rides along: no user or conversation id to pass on to Telnyx.
        { ...relayInput, user: sample.userId },
        { ...relayInput, region: "EU" },
        { ...relayInput, idempotencyKey: undefined },
        { ...relayInput, phoneE164: "416-555-0121" },
        { ...relayInput, messages: [] },
        { ...relayInput, messages: [{ role: "developer", content: "hi" }] },
        { ...relayInput, messages: [{ role: "user", content: "" }] },
        { ...relayInput, messages: [{ role: "user", content: "x".repeat(8_001) }] },
        { ...relayInput, messages: Array.from({ length: 61 }, () => relayInput.messages[1]) },
        { ...relayInput, messages: [{ role: "assistant", content: null }] },
        {
          ...relayInput,
          messages: [{ role: "assistant", content: null, tool_calls: Array(6).fill(relayCall) }],
        },
        { ...relayInput, messages: [{ role: "tool", content: "{}" }] },
        { ...relayInput, tools: [{ type: "retrieval", retrieval: { bucket_ids: ["b"] } }] },
        { ...relayInput, tools: Array(33).fill(relayTool) },
        { ...relayInput, toolChoice: "any" },
        // One bound over messages and tools together, in UTF-8 bytes (64,000).
        { ...relayInput, tools: Array(10).fill(bigTool) },
        {
          ...relayInput,
          messages: Array.from({ length: 5 }, () => ({ role: "user", content: "é".repeat(8_000) })),
        },
      ],
    },
    output: {
      valid: [
        {
          status: "ok",
          model: "moonshotai/Kimi-K3",
          message: { content: "Hi! What can I get you today?" },
          usage: { promptTokens: 320, completionTokens: 12 },
        },
        {
          status: "ok",
          model: "zai-org/GLM-5.3",
          message: { content: null, tool_calls: [relayCall] },
          usage: { promptTokens: 900, completionTokens: 40 },
        },
        { status: "refused", reason: "number_budget" },
        { status: "refused", reason: "global_ceiling" },
        { status: "refused", reason: "kill_switch" },
        { status: "refused", reason: "model_failed" },
      ],
      invalid: [
        { status: "refused", reason: "budget" },
        {
          status: "ok",
          model: "moonshotai/Kimi-K3",
          message: { content: null },
          usage: { promptTokens: 1, completionTokens: 1 },
        },
        {
          status: "ok",
          model: "moonshotai/Kimi-K3",
          message: { content: null, tool_calls: Array(6).fill(relayCall) },
          usage: { promptTokens: 1, completionTokens: 1 },
        },
        { status: "ok", model: "moonshotai/Kimi-K3", message: { content: "hi" } },
        {
          status: "ok",
          model: "moonshotai/Kimi-K3",
          message: { content: "hi" },
          usage: { promptTokens: -1, completionTokens: 1 },
        },
      ],
    },
  },
  sendOneTimeCode: {
    input: {
      valid: [
        {
          phoneE164: sample.phone,
          code: "123456",
          purpose: "setup",
          locale: "en",
          idempotencyKey: sample.idempotencyKey,
        },
        {
          phoneE164: sample.phone,
          code: "000000",
          purpose: "vendor_staff_phone",
          locale: "fr",
          idempotencyKey: "otp-send-2",
        },
      ],
      invalid: [
        {},
        {
          phoneE164: sample.phone,
          code: "12345",
          purpose: "setup",
          locale: "en",
          idempotencyKey: sample.idempotencyKey,
        },
        {
          phoneE164: sample.phone,
          code: "123456",
          purpose: "setup",
          locale: "en",
          idempotencyKey: sample.idempotencyKey,
          text: "Your code is 123456",
        },
        {
          phoneE164: "416-555-0121",
          code: "123456",
          purpose: "setup",
          locale: "en",
          idempotencyKey: sample.idempotencyKey,
        },
        {
          userId: sample.userId,
          code: "123456",
          purpose: "login",
          locale: "es",
          idempotencyKey: sample.idempotencyKey,
        },
      ],
    },
    output: {
      valid: [{ status: "sent" }, { status: "refused", reason: "opted_out" }],
      invalid: [
        { status: "refused" },
        { status: "refused", reason: "busy" },
        { status: "delivered" },
      ],
    },
  },
  readMenuPage: {
    input: {
      valid: [
        menuPage,
        // Exactly 3,000,000 bytes.
        { ...menuPage, contentBase64: `/9j/${"A".repeat(3_999_996)}` },
      ],
      invalid: [
        {},
        { vendorId: sample.vendorId, contentBase64: JPEG },
        { contentBase64: JPEG, idempotencyKey: sample.idempotencyKey },
        // One JPEG, which catalogue-quotes-service re-encoded: no other picture, no PDF.
        { ...menuPage, contentBase64: "iVBORw0KGgoAAAANSUhEUg==" },
        { ...menuPage, contentBase64: "JVBERi0xLjcKJXRlc3QK" },
        { ...menuPage, contentBase64: "/9j/!!!!" },
        { ...menuPage, contentBase64: `/9j/${"A".repeat(4_000_000)}` },
        // Nothing else rides along: no person, no prompt, no model.
        { ...menuPage, userId: sample.userId },
        { ...menuPage, prompt: "Read this menu" },
        { ...menuPage, model: "any" },
      ],
    },
    output: {
      valid: [
        { status: "ok", lines: [menuLine, { name: "Catch of the day" }, { printedPrice: "9" }] },
        // Longer than a draft keeps, and on two lines: cleaned here, flagged there.
        { status: "ok", lines: [{ ...menuLine, name: "x".repeat(301), description: "a\nb" }] },
        { status: "refused", reason: "month_budget" },
        { status: "refused", reason: "switched_off" },
        { status: "refused", reason: "nothing_read" },
        { status: "refused", reason: "too_many_lines" },
        { status: "refused", reason: "model_failed" },
      ],
      invalid: [
        { status: "ok" },
        // A page with nothing on it is `nothing_read`, never an empty success.
        { status: "ok", lines: [] },
        { status: "ok", lines: Array.from({ length: 201 }, () => menuLine) },
        // Neither a name nor a price: no item.
        { status: "ok", lines: [{ section: "Plats" }] },
        { status: "ok", lines: [{ ...menuLine, name: "" }] },
        { status: "ok", lines: [{ ...menuLine, name: "x".repeat(4_001) }] },
        { status: "ok", lines: [{ ...menuLine, printedPrice: 18.5 }] },
        { status: "refused", reason: "number_budget" },
        { status: "refused" },
      ],
    },
  },
};
