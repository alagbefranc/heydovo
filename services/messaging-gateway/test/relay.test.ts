import { messagingGatewayMethods } from "@heydovo/contracts";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker, { AgentOrchestratorRelayApi, AuthSecurityLookupApi } from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { relayModel, relayRpc } from "../src/relay";
import type { Alert } from "../src/alerts";
import type { RelayDeps, RelayInput, RelayStore } from "../src/relay";
import type { Fetch } from "../src/telnyx-send";
import { phoneHash } from "../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY, FAKE_TELNYX_API_KEY } from "./fake-keys";
import { NOW, NUMBER, asWorkerd } from "./helpers";

const KIMI = "moonshotai/Kimi-K3";
const GLM = "zai-org/GLM-5.3";
const URL_ = "https://api.telnyx.com/v2/ai/openai/chat/completions";
// December 2026 has 31 days: the day's share of $50 is 1,612,903 micro-USD.
const SHARE = Math.floor(50_000_000 / 31);
const LOG_MARKER = "zebra-umbrella-7781";

/** In-memory RelayStore with the same rules as the SQL (src/db.ts, pgTAP 23). */
function memoryStore() {
  const usage = new Map<string, { turns: number; tokens: number; lastKey: string }>();
  const spend = new Map<string, { reported: number; estimated: number }>();
  const flags = new Map<string, string>();
  const store: RelayStore = {
    killSwitchOn: () => Promise.resolve(flags.has("kill_switch")),
    reserveTurn: (hash, day, key, maxTurns, tokenRoom) => {
      const id = `${hash}|${day}`;
      const row = usage.get(id);
      if (row === undefined) {
        usage.set(id, { turns: 1, tokens: 0, lastKey: key });
        return Promise.resolve(0);
      }
      if (row.tokens > tokenRoom || (row.lastKey !== key && row.turns >= maxTurns))
        return Promise.resolve(undefined);
      if (row.lastKey !== key) row.turns += 1;
      row.lastKey = key;
      return Promise.resolve(row.tokens);
    },
    daySpend: (day) => Promise.resolve(spend.get(day) ?? { reported: 0, estimated: 0 }),
    hold: (hash, day, tokens, microUsd) => {
      const row = usage.get(`${hash}|${day}`);
      if (row !== undefined) row.tokens += tokens;
      const was = spend.get(day) ?? { reported: 0, estimated: 0 };
      spend.set(day, { ...was, estimated: was.estimated + microUsd });
      return Promise.resolve();
    },
    settle: (hash, day, tokens, reported, estimated, monthStart, nextMonth) => {
      const row = usage.get(`${hash}|${day}`);
      if (row !== undefined) row.tokens += tokens;
      const was = spend.get(day) ?? { reported: 0, estimated: 0 };
      spend.set(day, {
        reported: was.reported + reported,
        estimated: Math.max(0, was.estimated + estimated),
      });
      let month = 0;
      for (const [d, v] of spend)
        if (d >= monthStart && d < nextMonth) month += v.reported + v.estimated;
      return Promise.resolve({ day: spend.get(day)?.reported ?? 0, month });
    },
    setFlag: (key, _at, reason) => {
      if (flags.has(key)) return Promise.resolve(false);
      flags.set(key, reason);
      return Promise.resolve(true);
    },
  };
  const setSpend = (day: string, reported: number, estimated = 0) =>
    spend.set(day, { reported, estimated });
  return { store, usage, spend, flags, setSpend };
}

interface Reply {
  status?: number;
  body?: unknown;
  error?: Error;
}

const ok = (content: string | null, extra: Record<string, unknown> = {}, usage = [300, 20]) => ({
  body: {
    id: "chatcmpl-1",
    model: KIMI,
    choices: [
      { index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: usage[0], completion_tokens: usage[1], total_tokens: 0 },
  },
});

/** Telnyx stand-in: answers each request with the next reply (the last one repeats). */
function telnyx(replies: Reply[], onRequest: () => void = () => undefined) {
  const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const fetcher: Fetch = (url, init) => {
    onRequest();
    requests.push({ url, init, body: JSON.parse(init.body as string) as Record<string, unknown> });
    const reply = replies[Math.min(requests.length - 1, replies.length - 1)] ?? {};
    if (reply.error !== undefined) return Promise.reject(reply.error);
    return Promise.resolve(
      new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 }),
    );
  };
  return { requests, fetcher: asWorkerd(fetcher) };
}

function setup(replies: Reply[] = [ok("Hi! What can I get you?")], now = NOW, stepMs = 0) {
  const mem = memoryStore();
  const clock = { now };
  const t = telnyx(replies, () => {
    clock.now += stepMs;
  });
  const lines: string[] = [];
  const alerts: Alert[] = [];
  const deps: RelayDeps = {
    apiKey: FAKE_TELNYX_API_KEY,
    fetch: t.fetcher,
    now: () => clock.now,
    store: mem.store,
    hashKey: FAKE_OPT_OUT_HASH_KEY,
    log: createLogger({
      service: "messaging-gateway",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    }),
    alert: (a) => {
      alerts.push(a);
      return Promise.resolve(true);
    },
  };
  return { deps, mem, requests: t.requests, lines, alerts };
}

/** The relay's prompt estimate: UTF-8 bytes of [messages, tools] / 3, rounded up. */
const estimate = (i: RelayInput) =>
  Math.ceil(new TextEncoder().encode(JSON.stringify([i.messages, i.tools ?? []])).length / 3);

const reasoned = (content: string, completion: number, reasoning: number) => {
  const reply = ok(content, {}, [300, completion]);
  Object.assign(reply.body.usage, { completion_tokens_details: { reasoning_tokens: reasoning } });
  return reply;
};

let keyN = 0;
const input = (over: Partial<RelayInput> = {}): RelayInput => ({
  phoneE164: NUMBER,
  verified: true,
  model: KIMI,
  messages: [
    { role: "system", content: "You are Dovo." },
    { role: "user", content: `I want injera ${LOG_MARKER}` },
  ],
  idempotencyKey: `relay-key-${String((keyN += 1)).padStart(4, "0")}`,
  ...over,
});

const DAY = "2026-12-03";

describe("relayModel: the request to Telnyx", () => {
  it("posts to api.telnyx.com's chat completions with the fixed region, mode and max_tokens, no user", async () => {
    const s = setup();
    const i = input({ toolChoice: "auto", tools: [tool()] });
    const out = await relayModel(s.deps, i);
    expect(out).toEqual({
      status: "ok",
      model: KIMI,
      message: { content: "Hi! What can I get you?" },
      usage: { promptTokens: 300, completionTokens: 20 },
    });
    expect(messagingGatewayMethods.relayModel.output.safeParse(out).success).toBe(true);
    expect(s.requests).toHaveLength(1);
    const [r] = s.requests;
    expect(r?.url).toBe(URL_);
    expect(r?.init.method).toBe("POST");
    expect(r?.init.redirect).toBe("manual");
    expect(r?.init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(r?.init.headers).get("authorization")).toBe(`Bearer ${FAKE_TELNYX_API_KEY}`);
    expect(Object.keys(r?.body ?? {}).sort()).toEqual(
      [
        "max_tokens",
        "messages",
        "mode",
        "model",
        "region",
        "stream",
        "tool_choice",
        "tools",
      ].sort(),
    );
    expect(r?.body).toMatchObject({
      model: KIMI,
      // D-117: the number's remaining allowance less the prompt estimate, capped at the model's
      // 64,000; a fresh verified number (200,000 a day, D-148) gets the model cap.
      max_tokens: 64_000,
      region: "USA",
      mode: "strict",
      stream: false,
      tool_choice: "auto",
    });
  });

  it("never sends the number, its hash or the idempotency key to Telnyx", async () => {
    const s = setup();
    const i = input();
    await relayModel(s.deps, i);
    const sent = s.requests[0]?.init.body as string;
    const hash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER);
    for (const leak of [NUMBER, NUMBER.slice(2), hash, i.idempotencyKey]) {
      expect(sent).not.toContain(leak);
    }
  });

  it("sends the request's maxTokens when it is lower than the allowance", async () => {
    const s = setup();
    await relayModel(s.deps, input({ maxTokens: 120 }));
    expect(s.requests[0]?.body["max_tokens"]).toBe(120);
  });

  it("the contract refuses another model, maxTokens over 64,000, a region or a user field", () => {
    const schema = messagingGatewayMethods.relayModel.input;
    expect(schema.safeParse(input()).success).toBe(true);
    expect(schema.safeParse(input({ maxTokens: 64_000 })).success).toBe(true);
    for (const bad of [
      { model: "meta-llama/Llama-3.3-70B-Instruct" },
      { maxTokens: 64_001 },
      { region: "EU" },
      { user: "u-1" },
    ]) {
      expect(schema.safeParse({ ...input(), ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("passes tool calls back, cut to the first 5", async () => {
    const calls = Array.from({ length: 7 }, (_, n) => ({
      id: `call_${String(n)}`,
      type: "function",
      function: { name: "search_products", arguments: `{"query":"q${String(n)}"}` },
      index: n,
    }));
    const s = setup([ok(null, { tool_calls: calls })]);
    const out = await relayModel(s.deps, input());
    expect(out.status).toBe("ok");
    if (out.status !== "ok") return;
    expect(out.message.tool_calls).toHaveLength(5);
    expect(out.message.tool_calls?.[4]).toEqual({
      id: "call_4",
      type: "function",
      function: { name: "search_products", arguments: '{"query":"q4"}' },
    });
    expect(out.message.content).toBeNull();
  });
});

function tool() {
  return {
    type: "function" as const,
    function: { name: "search_products", parameters: { type: "object" } },
  };
}

describe("relayModel: failure (D-078 rule 8)", () => {
  it("retries the primary once, then the fallback once, then refuses model_failed", async () => {
    // A bad reply Telnyx reported: retried. A try with no reported usage is not (below).
    const s = setup([ok("")]);
    const out = await relayModel(s.deps, input());
    expect(out).toEqual({ status: "refused", reason: "model_failed" });
    expect(s.requests.map((r) => r.body["model"])).toEqual([KIMI, KIMI, GLM]);
  });

  it("answers from the fallback when the primary fails twice", async () => {
    const s = setup([ok(""), { status: 429 }, ok("Salut!")]);
    const out = await relayModel(s.deps, input());
    expect(out).toMatchObject({ status: "ok", model: GLM, message: { content: "Salut!" } });
  });

  it("answers from the retry when the primary fails once", async () => {
    const s = setup([ok(""), ok("Hello")]);
    const out = await relayModel(s.deps, input());
    expect(out).toMatchObject({ status: "ok", model: KIMI });
    expect(s.requests).toHaveLength(2);
  });

  it("GLM asked for directly has no fallback: one retry, then model_failed", async () => {
    const s = setup([ok("")]);
    const out = await relayModel(s.deps, input({ model: GLM }));
    expect(out).toEqual({ status: "refused", reason: "model_failed" });
    expect(s.requests.map((r) => r.body["model"])).toEqual([GLM, GLM]);
  });

  it.each([
    ["no choices", { body: { usage: { prompt_tokens: 1, completion_tokens: 1 } } }],
    ["an empty reply", ok("")],
    ["a reply too long", ok("x".repeat(16_001))],
    ["a malformed tool call", ok(null, { tool_calls: [{ id: "c", type: "function" }] })],
  ])("%s is a failed try", async (_name, reply) => {
    const s = setup([reply]);
    const out = await relayModel(s.deps, input());
    expect(out).toEqual({ status: "refused", reason: "model_failed" });
    expect(s.requests).toHaveLength(3);
  });

  it("a 301 is never followed, not retried and not charged: model_failed at once", async () => {
    const s = setup([{ status: 301 }]);
    expect(await relayModel(s.deps, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
    expect(s.requests.map((r) => new URL(r.url).host)).toEqual(["api.telnyx.com"]);
    expect(s.requests[0]?.init.redirect).toBe("manual");
    expect(s.mem.spend.get(DAY)).toEqual({ reported: 0, estimated: 0 });
    expect([...s.mem.usage.values()][0]?.tokens).toBe(0);
    expect(s.lines.join("\n")).toContain('"httpStatus":301');
  });

  it.each([400, 401, 403, 422])(
    "a %i is not retried: model_failed at once, its status logged",
    async (status) => {
      const s = setup([{ status }]);
      expect(await relayModel(s.deps, input())).toEqual({
        status: "refused",
        reason: "model_failed",
      });
      expect(s.requests).toHaveLength(1);
      expect(s.lines.join("\n")).toContain(`"httpStatus":${String(status)}`);
      expect(s.mem.spend.get(DAY)).toEqual({ reported: 0, estimated: 0 });
      expect([...s.mem.usage.values()][0]?.tokens).toBe(0);
    },
  );

  it.each([
    ["a 429", { status: 429 }],
    ["a 503", { status: 503 }],
    ["a lost connection", { error: new TypeError("network") }],
  ])(
    "%s: the model most likely never ran: charged the prompt estimate at the input price, then the retry and fallback",
    async (_n, reply) => {
      const s = setup([reply]);
      const i = input({ verified: false });
      expect(await relayModel(s.deps, i)).toEqual({ status: "refused", reason: "model_failed" });
      expect(s.requests.map((r) => r.body["model"])).toEqual([KIMI, KIMI, GLM]);
      const e = estimate(i);
      expect(s.mem.spend.get(DAY)).toEqual({
        reported: 0,
        estimated: 2 * Math.ceil((e * 2_700_000) / 1e6) + Math.ceil((e * 1_250_000) / 1e6),
      });
      expect([...s.mem.usage.values()][0]?.tokens).toBe(3 * e);
      // Each later try's max_tokens is recomputed from what the earlier ones were charged.
      expect(s.requests.map((r) => r.body["max_tokens"])).toEqual([
        40_000 - e,
        40_000 - 2 * e,
        40_000 - 3 * e,
      ]);
    },
  );

  it.each([
    ["a timeout", { error: new DOMException("t", "TimeoutError") }],
    ["a 200 not JSON", { body: "<html>" }],
    ["a 200 without usage", { body: { choices: [{ message: { content: "Hi" } }] } }],
  ])(
    "%s: charged the prompt estimate + min(max_tokens, 3,000) as an estimate, then the retry",
    async (_n, reply) => {
      const s = setup([reply, ok("Hello")]);
      const i = input({ verified: false });
      expect((await relayModel(s.deps, i)).status).toBe("ok");
      const e = estimate(i);
      expect(s.mem.spend.get(DAY)?.estimated).toBe(
        Math.ceil((e * 2_700_000 + 3_000 * 13_500_000) / 1e6),
      );
      expect(s.requests[1]?.body["max_tokens"]).toBe(40_000 - (e + 3_000) - e);
    },
  );

  it("the timeout charge is capped by the try's own max_tokens", async () => {
    const s = setup([{ error: new DOMException("t", "TimeoutError") }, ok("Hello")]);
    const i = input({ maxTokens: 500 });
    await relayModel(s.deps, i);
    const e = estimate(i);
    expect(s.mem.spend.get(DAY)?.estimated).toBe(
      Math.ceil((e * 2_700_000 + 500 * 13_500_000) / 1e6),
    );
  });

  it("two unanswered verified calls do not block everyone for the day", async () => {
    const s = setup([{ error: new DOMException("t", "TimeoutError") }]);
    await relayModel(s.deps, input());
    await relayModel(s.deps, input({ phoneE164: "+12045550199" }));
    const t = setup();
    t.mem.setSpend(DAY, 0, s.mem.spend.get(DAY)?.estimated ?? 0);
    expect((await relayModel(t.deps, input({ verified: false }))).status).toBe("ok");
  });

  it("stops at the 75 s deadline: no try starts after it", async () => {
    // Each try takes 40 s on the clock: the third would start at 80 s.
    const s = setup([ok("")], NOW, 40_000);
    expect(await relayModel(s.deps, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
    expect(s.requests).toHaveLength(2);
  });

  it("finish_reason length is a bad reply, tool calls or plain text (D-117)", async () => {
    const call = { id: "c1", type: "function", function: { name: "track", arguments: '{"ref":' } };
    const cut = (extra: Record<string, unknown>) => {
      const reply = ok(null, extra);
      (reply.body.choices[0] as { finish_reason: string }).finish_reason = "length";
      return reply;
    };
    const calls = setup([cut({ tool_calls: [call] })]);
    expect(await relayModel(calls.deps, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
    // D-117: no truncated text is passed on either.
    const text = setup([cut({ content: "A long answer, cut" })]);
    expect(await relayModel(text.deps, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
  });
});

describe("relayModel: the visible reply, at most 800 tokens (D-117)", () => {
  it("with reasoning tokens reported: visible = completion - reasoning", async () => {
    const fine = setup([reasoned("Here you go", 5_000, 4_500)]);
    expect(await relayModel(fine.deps, input())).toMatchObject({
      status: "ok",
      usage: { promptTokens: 300, completionTokens: 5_000 },
    });
    const long = setup([reasoned("Here you go", 5_000, 4_100)]);
    expect(await relayModel(long.deps, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
    expect(long.lines.join("\n")).toContain('"reason":"bad_reply"');
  });

  it("without them: estimated from the reply's UTF-8 bytes / 3", async () => {
    const fine = setup([ok("x".repeat(2_400), {}, [300, 30_000])]);
    expect((await relayModel(fine.deps, input())).status).toBe("ok");
    const long = setup([ok("é".repeat(1_201), {}, [300, 900])]);
    expect(await relayModel(long.deps, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
  });
});

describe("relayModel: per-number budgets (D-109 item 2)", () => {
  it.each([
    [true, 40],
    [false, 10],
  ])(
    "verified %s: %i turns a day, then number_budget with no model call",
    async (verified, turns) => {
      const s = setup([ok("ok", {}, [1, 1])]);
      for (let n = 0; n < turns; n += 1) {
        expect((await relayModel(s.deps, input({ verified }))).status).toBe("ok");
      }
      const calls = s.requests.length;
      expect(await relayModel(s.deps, input({ verified }))).toEqual({
        status: "refused",
        reason: "number_budget",
      });
      expect(s.requests).toHaveLength(calls);
    },
  );

  it.each([
    [true, 200_000], // D-148 (was 60,000, D-109 item 2)
    [false, 40_000],
  ])("verified %s: %i tokens a day, prompt and completion together", async (verified, tokens) => {
    const e = estimate(input({ verified }));
    // One token short of the limit with the next prompt: still sent; then refused.
    const s = setup([ok("a", {}, [tokens - e - 1, 0]), ok("b", {}, [e, 0])]);
    expect((await relayModel(s.deps, input({ verified }))).status).toBe("ok");
    expect((await relayModel(s.deps, input({ verified }))).status).toBe("ok");
    const hash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER);
    expect(s.mem.usage.get(`${hash}|${DAY}`)?.tokens).toBe(tokens - 1);
    expect(await relayModel(s.deps, input({ verified }))).toEqual({
      status: "refused",
      reason: "number_budget",
    });
    expect(s.requests).toHaveLength(2);
  });

  it("refuses only when used + the prompt estimate reach the limit; else sends what is left", async () => {
    const e = estimate(input());
    const s = setup([ok("a", {}, [40_000 - e - 10, 0]), ok("b", {}, [e, 5])]);
    expect((await relayModel(s.deps, input({ verified: false }))).status).toBe("ok");
    // 40,000 - e - 10 used: the next call gets max_tokens 10, so prompt + reply fit what is left.
    expect((await relayModel(s.deps, input({ verified: false }))).status).toBe("ok");
    expect(s.requests[1]?.body["max_tokens"]).toBe(10);
    // 39,995 used: used + e reaches 40,000 (D-145).
    expect(await relayModel(s.deps, input({ verified: false }))).toEqual({
      status: "refused",
      reason: "number_budget",
    });
    expect(s.requests).toHaveLength(2);
  });

  it("recomputes max_tokens for each try from what is left after the earlier tries' charges", async () => {
    const e = estimate(input());
    // Bad replies that Telnyx billed 3,000 and then 500 tokens, then an answer.
    const s = setup([ok("", {}, [1_000, 2_000]), ok("", {}, [400, 100]), ok("Salut")]);
    expect((await relayModel(s.deps, input({ verified: false }))).status).toBe("ok");
    expect(s.requests.map((r) => r.body["max_tokens"])).toEqual([
      40_000 - e,
      40_000 - 3_000 - e,
      40_000 - 3_000 - 500 - e,
    ]);
  });

  it("a verified number (200,000 a day, D-148) with 100,000 used is still served; max_tokens never above 64,000", async () => {
    const e = estimate(input());
    // 100,000 used, then 150,000: the model cap binds first, then what is left of the day.
    const s = setup([ok("a", {}, [100_000, 0]), ok("b", {}, [50_000, 0]), ok("c", {}, [e, 0])]);
    expect((await relayModel(s.deps, input())).status).toBe("ok");
    expect((await relayModel(s.deps, input())).status).toBe("ok");
    expect((await relayModel(s.deps, input())).status).toBe("ok");
    expect(s.requests.map((r) => r.body["max_tokens"])).toEqual([
      64_000,
      64_000,
      200_000 - 150_000 - e,
    ]);
    for (const r of s.requests) expect(r.body["max_tokens"]).toBeLessThanOrEqual(64_000);
  });

  it("estimates the prompt from UTF-8 bytes, not characters", async () => {
    // 28,000 used leaves 12,000. 3 x 8,000 "é" are 48,000 bytes: an estimate of 16,000 reaches
    // it. By characters (24,000 / 3 = 8,000) it would pass. Both within the contract's bounds.
    const s = setup([ok("a", {}, [28_000, 0])]);
    expect((await relayModel(s.deps, input({ verified: false }))).status).toBe("ok");
    const french = input({
      verified: false,
      messages: Array.from({ length: 3 }, () => ({
        role: "user" as const,
        content: "é".repeat(8_000),
      })),
    });
    expect(await relayModel(s.deps, french)).toEqual({
      status: "refused",
      reason: "number_budget",
    });
    expect(s.requests).toHaveLength(1);
  });

  it("stores the number only as its keyed hash, per UTC day; a new day starts again", async () => {
    const s = setup([ok("ok", {}, [1, 1])]);
    for (let n = 0; n < 10; n += 1) await relayModel(s.deps, input({ verified: false }));
    const keys = [...s.mem.usage.keys()];
    expect(keys).toEqual([`${await phoneHash(FAKE_OPT_OUT_HASH_KEY, NUMBER)}|${DAY}`]);
    expect(JSON.stringify(keys)).not.toContain("5550123");
    const tomorrow = { ...s.deps, now: () => NOW + 86_400_000 };
    expect((await relayModel(tomorrow, input({ verified: false }))).status).toBe("ok");
  });

  it("a repeat of the last key is not a new turn", async () => {
    const s = setup([ok("ok", {}, [1, 1])]);
    const i = input({ verified: false });
    for (let n = 0; n < 9; n += 1) await relayModel(s.deps, input({ verified: false }));
    expect((await relayModel(s.deps, i)).status).toBe("ok");
    expect((await relayModel(s.deps, i)).status).toBe("ok");
    expect((await relayModel(s.deps, input({ verified: false }))).status).toBe("refused");
  });
});

describe("relayModel: the global budget (D-060 item 7, D-078 rule 2, D-109 item 2)", () => {
  it("at 70% of the day's share refuses unverified numbers only", async () => {
    const s = setup();
    s.mem.setSpend(DAY, 0, Math.ceil(SHARE * 0.7));
    expect(await relayModel(s.deps, input({ verified: false }))).toEqual({
      status: "refused",
      reason: "global_ceiling",
    });
    expect(s.requests).toHaveLength(0);
    // A global refusal burns no turn of the number's.
    expect(s.mem.usage.size).toBe(0);
    expect((await relayModel(s.deps, input({ verified: true }))).status).toBe("ok");
    // Spend so far only (D-109 item 2): just under 70% passes.
    s.mem.setSpend(DAY, 0, Math.ceil(SHARE * 0.7) - 1);
    expect((await relayModel(s.deps, input({ verified: false }))).status).toBe("ok");
  });

  it("reported + estimated at 100% refuses everyone, not persisted; only reported flips the switch", async () => {
    const s = setup();
    s.mem.setSpend(DAY, SHARE - 1, 1);
    expect(await relayModel(s.deps, input({ verified: true }))).toEqual({
      status: "refused",
      reason: "global_ceiling",
    });
    expect(s.requests).toHaveLength(0);
    expect(s.mem.usage.size).toBe(0);
    expect(s.mem.flags.has("kill_switch")).toBe(false);
    s.mem.setSpend(DAY, SHARE - 2, 1);
    expect((await relayModel(s.deps, input({ verified: true }))).status).toBe("ok");
  });

  it("estimates never flip the kill switch: an outage cannot latch it", async () => {
    const s = setup([{ status: 503 }]);
    s.mem.setSpend(DAY, 0, SHARE * 2);
    for (const verified of [false, true])
      expect(await relayModel(s.deps, input({ verified }))).toEqual({
        status: "refused",
        reason: "global_ceiling",
      });
    expect(s.mem.flags.has("kill_switch")).toBe(false);
    // The next day, with no spend, the relay calls the model again.
    const tomorrow = { ...s.deps, now: () => NOW + 86_400_000 };
    expect(await relayModel(tomorrow, input())).toEqual({
      status: "refused",
      reason: "model_failed",
    });
    expect(s.requests).toHaveLength(3);
  });

  it("at 100% flips the kill switch, persisted, and refuses everyone with no call", async () => {
    const s = setup();
    s.mem.setSpend(DAY, SHARE);
    expect(await relayModel(s.deps, input())).toEqual({ status: "refused", reason: "kill_switch" });
    expect(s.mem.flags.get("kill_switch")).toBe("global_ceiling");
    // The next day, with no spend, it stays on until flipped back (by hand, next slice).
    const tomorrow = { ...s.deps, now: () => NOW + 86_400_000 };
    expect(await relayModel(tomorrow, input())).toEqual({
      status: "refused",
      reason: "kill_switch",
    });
    expect(s.requests).toHaveLength(0);
    expect(s.lines.filter((l) => l.includes("relay_kill_switch_on"))).toHaveLength(1);
    // One alert record for ops-monitor (D-118 item 2), only when this call set the switch.
    expect(s.alerts).toEqual([{ kind: "kill_switch_on", reason: "global_ceiling" }]);
  });

  it("a call that crosses 100% flips the switch when its spend is recorded", async () => {
    // Kimi-K3: $2.70 and $13.50 per million tokens in and out (Telnyx's price list).
    const s = setup([ok("ok", {}, [1_000, 800])]);
    s.mem.setSpend(DAY, SHARE - 1);
    expect((await relayModel(s.deps, input())).status).toBe("ok");
    expect(s.mem.spend.get(DAY)?.reported).toBe(SHARE - 1 + Math.ceil(1_000 * 2.7 + 800 * 13.5));
    expect(s.mem.flags.has("kill_switch")).toBe(true);
    expect(s.alerts).toEqual([{ kind: "kill_switch_on", reason: "global_ceiling" }]);
  });

  it("a call is counted as an estimate before it is made, and corrected to its real cost after", async () => {
    const i = input();
    const e = estimate(i);
    let during: unknown;
    const s = setup([ok("ok", {}, [1_000, 800])]);
    const { fetch } = s.deps;
    s.deps.fetch = (url, init) => {
      during = [s.mem.spend.get(DAY), [...s.mem.usage.values()][0]?.tokens];
      return fetch(url, init);
    };
    await relayModel(s.deps, i);
    expect(during).toEqual([
      { reported: 0, estimated: Math.ceil((e * 2_700_000 + 3_000 * 13_500_000) / 1e6) },
      e + 3_000,
    ]);
    expect(s.mem.spend.get(DAY)).toEqual({
      reported: Math.ceil(1_000 * 2.7 + 800 * 13.5),
      estimated: 0,
    });
    expect([...s.mem.usage.values()][0]?.tokens).toBe(1_800);
  });

  it("the estimate made before a call never flips the kill switch nor warns of the month", async () => {
    const s = setup([ok("ok", {}, [1, 1])]);
    s.mem.setSpend(DAY, SHARE - 1_000);
    s.mem.setSpend("2026-12-01", 25_000_000 - SHARE + 900);
    expect((await relayModel(s.deps, input())).status).toBe("ok");
    expect([...s.mem.flags.keys()]).toEqual([]);
  });

  it("the kill switch refuses before anything is counted", async () => {
    const s = setup();
    s.mem.flags.set("kill_switch", "global_ceiling");
    expect(await relayModel(s.deps, input())).toEqual({ status: "refused", reason: "kill_switch" });
    expect(s.mem.usage.size).toBe(0);
    expect(s.requests).toHaveLength(0);
  });

  it("warns once each at 50% and 80% of the month", async () => {
    const s = setup([ok("ok", {}, [1, 1])]);
    // November's spend does not count toward December.
    s.mem.setSpend("2026-11-30", 40_000_000);
    s.mem.setSpend("2026-12-01", 25_000_000);
    await relayModel(s.deps, input());
    await relayModel(s.deps, input());
    s.mem.setSpend("2026-12-02", 15_000_000);
    await relayModel(s.deps, input());
    const alerts = s.lines.filter((l) => l.includes("relay_budget_alert"));
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toContain('"percent":50');
    expect(alerts[1]).toContain('"percent":80');
    expect([...s.mem.flags.keys()].sort()).toEqual(["alert_50:2026-12", "alert_80:2026-12"]);
  });
});

describe("relayModel: logs", () => {
  it("hold outcome, model, token counts and reasons: never the number, a prompt or a reply", async () => {
    const all: string[] = [];
    for (const replies of [
      [ok(`Sure ${LOG_MARKER}`)],
      [{ status: 503, body: { errors: [{ detail: `${NUMBER} ${LOG_MARKER}` }] } }],
    ]) {
      const s = setup(replies);
      await relayModel(s.deps, input());
      all.push(...s.lines);
    }
    const text = all.join("\n");
    expect(text).toContain('"outcome":"ok"');
    expect(text).toContain('"usageIn":300');
    expect(text).toContain('"reason":"model_failed"');
    expect(text).not.toMatch(/5550123|zebra|injera|KEYfake|You are Dovo/);
  });
});

describe("relayRpc", () => {
  const meta = () => ({ correlationId: uuidv7() });

  it("refuses a malformed input or meta with VALIDATION_FAILED before anything else", async () => {
    const s = setup();
    for (const [i, m] of [
      [{ ...input(), model: "gpt-4o" }, meta()],
      [input(), {}],
    ] as const) {
      await expect(relayRpc(i, m, () => s.deps)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        status: 400,
      });
    }
    expect(s.requests).toHaveLength(0);
  });

  it("without a valid config, or when the database fails before the call, is UNAVAILABLE with no call", async () => {
    expect(messagingGatewayMethods.relayModel.errors).toContain("UNAVAILABLE");
    await expect(relayRpc(input(), meta(), () => undefined)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    const s = setup();
    s.deps.store.killSwitchOn = () => Promise.reject(new Error("db down"));
    await expect(relayRpc(input(), meta(), () => s.deps)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(s.requests).toHaveLength(0);
  });

  it("when a call's cost cannot be written, the model is not called at all", async () => {
    const s = setup();
    s.deps.store.hold = () => Promise.reject(new Error("db down"));
    await expect(relayRpc(input(), meta(), () => s.deps)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(s.requests).toHaveLength(0);
  });

  it("nor again, when the write fails between two tries", async () => {
    const s = setup([{ status: 503 }]);
    const hold = s.deps.store.hold.bind(s.deps.store);
    let writes = 0;
    s.deps.store.hold = (...args) => {
      writes += 1;
      return writes > 1 ? Promise.reject(new Error("db down")) : hold(...args);
    };
    await expect(relayRpc(input(), meta(), () => s.deps)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(s.requests).toHaveLength(1);
  });

  it("still returns the reply when its exact cost cannot be written: the estimate stays counted", async () => {
    const s = setup();
    s.deps.store.settle = () => Promise.reject(new Error("db down"));
    const i = input();
    expect((await relayRpc(i, meta(), () => s.deps)).status).toBe("ok");
    expect(s.lines.join("\n")).toContain("relay_record_failed");
    const e = estimate(i);
    expect(s.mem.spend.get(DAY)).toEqual({
      reported: 0,
      estimated: Math.ceil((e * 2_700_000 + 3_000 * 13_500_000) / 1e6),
    });
    expect([...s.mem.usage.values()][0]?.tokens).toBe(e + 3_000);
  });
});

describe("the AgentOrchestratorRelayApi entrypoint", () => {
  type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;

  it("is for agent-orchestrator alone, exposing only relayModel; no other entrypoint has it", () => {
    expect(messagingGatewayMethods.relayModel.callers).toEqual(["agent-orchestrator"]);
    const own = Object.getOwnPropertyNames(AgentOrchestratorRelayApi.prototype).filter(
      (k) => k !== "constructor",
    );
    expect(own).toEqual(["relayModel"]);
    expect(Object.getOwnPropertyNames(AuthSecurityLookupApi.prototype)).not.toContain("relayModel");
    expect("relayModel" in worker).toBe(false);
  });

  it("refuses a malformed call with VALIDATION_FAILED over RPC", async () => {
    const fn = (exports as unknown as Record<string, Stub | undefined>)[
      "AgentOrchestratorRelayApi"
    ]?.["relayModel"];
    if (fn === undefined) throw new Error("no stub for AgentOrchestratorRelayApi");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const call = async () => await fn({ ...input(), model: "gpt-4o" }, meta());
    await expect(call()).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(lines.join("\n")).not.toMatch(/5550123|zebra/);
    vi.restoreAllMocks();
  });

  function meta() {
    return { correlationId: uuidv7() };
  }
});
