import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { ProviderRefusal } from "../src/provider";
import { inRegion, rankQuotes } from "../src/select";
import { DROPOFF, getQuote, meta, MINUTE, PICKUP, QUOTE_INPUT, setup, START } from "./helpers";

const at = (minutes: number) => new Date(START + minutes * MINUTE);
const q = (name: string, feeCents: number, etaMin: number, priority = 1) => ({
  name,
  feeCents,
  etaAt: at(etaMin),
  priority,
});
const names = (list: { name: string }[]) => list.map((x) => x.name);

describe("the selection rule (§11 step 3), provider-neutral", () => {
  it("the cheapest wins unless it is more than the tolerance slower than the fastest", () => {
    expect(names(rankQuotes([q("a", 900, 30), q("b", 700, 44)], 15))).toEqual(["b", "a"]);
    expect(names(rankQuotes([q("a", 900, 30), q("b", 700, 45)], 15))).toEqual(["b", "a"]);
    expect(names(rankQuotes([q("a", 900, 30), q("b", 700, 46)], 15))).toEqual(["a", "b"]);
    expect(names(rankQuotes([q("a", 900, 30), q("b", 700, 31)], 0))).toEqual(["a", "b"]);
  });

  it("ties go to the earlier, then to the higher priority; alternatives follow by fee", () => {
    expect(names(rankQuotes([q("a", 700, 40), q("b", 700, 35)], 15))).toEqual(["b", "a"]);
    expect(names(rankQuotes([q("a", 700, 40, 2), q("b", 700, 40, 1)], 15))).toEqual(["b", "a"]);
    expect(names(rankQuotes([q("slow", 500, 90), q("x", 900, 30), q("y", 800, 40)], 15))).toEqual([
      "x",
      "slow",
      "y",
    ]);
    expect(names(rankQuotes([q("only", 900, 30)], 15))).toEqual(["only"]);
  });

  it("a provider limited to regions serves only there (province or province:city)", () => {
    const base = { provider: "uber_direct" as const, enabled: true, priority: 1 };
    expect(inRegion(base, PICKUP)).toBe(true);
    expect(inRegion({ ...base, regions: ["MB"] }, PICKUP)).toBe(true);
    expect(inRegion({ ...base, regions: ["MB:winnipeg"] }, PICKUP)).toBe(true);
    expect(inRegion({ ...base, regions: ["MB:brandon", "ON"] }, PICKUP)).toBe(false);
    expect(inRegion({ ...base, regions: [] }, PICKUP)).toBe(false);
  });
});

describe("quote", () => {
  it("answers a fresh quote with when it expires, stores it and publishes delivery.quoted", async () => {
    const t = setup();
    const out = await getQuote(t);
    expect(out).toEqual({
      best: {
        quoteId: expect.any(String) as string,
        provider: "uber_direct",
        feeCents: 799,
        etaAt: at(45).toISOString(),
        expiresAt: at(15).toISOString(),
      },
      alternatives: [],
    });
    expect(t.uber.calls.quote[0]).toEqual({
      pickup: PICKUP,
      dropoff: DROPOFF,
      orderValueCents: 4_250,
      readyAt: new Date(QUOTE_INPUT.readyAt),
    });
    expect(t.memory.state.quotes).toHaveLength(1);
    expect(t.events("delivery.quoted").map((e) => e.data)).toEqual([
      {
        quoteId: out.best.quoteId,
        provider: "uber_direct",
        feeCents: 799,
        etaAt: out.best.etaAt,
        expiresAt: out.best.expiresAt,
      },
    ]);
  });

  it("the ready time asked of the provider is never in the past", async () => {
    const t = setup();
    t.advance(20 * MINUTE); // past QUOTE_INPUT's ready time (12:10)
    t.uber.control.quote = {
      providerQuoteId: "dqt_fake2",
      feeCents: 799,
      etaAt: at(65),
      expiresAt: at(35),
    };
    await getQuote(t);
    expect(t.uber.calls.quote[0]?.readyAt.getTime()).toBe(at(20).getTime());
    expect(t.memory.state.quotes[0]?.readyAt.getTime()).toBe(at(20).getTime());
  });

  it("asking again is a new quote from the provider, never a cached one", async () => {
    const t = setup();
    const first = await getQuote(t);
    t.uber.control.quote = {
      providerQuoteId: "dqt_fake2",
      feeCents: 950,
      etaAt: at(50),
      expiresAt: at(16),
    };
    const second = await getQuote(t);
    expect(second.best.quoteId).not.toBe(first.best.quoteId);
    expect(second.best.feeCents).toBe(950);
    expect(t.uber.calls.quote).toHaveLength(2);
  });

  it("no provider covering the area is NO_COVERAGE: the caller falls back to self-delivery, then pickup", async () => {
    const t = setup();
    t.uber.control.quote = new ProviderRefusal("no_coverage");
    await expect(t.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "NO_COVERAGE" });
    const off = setup();
    off.memory.state.configs[0] = { provider: "uber_direct", enabled: false, priority: 1 };
    await expect(off.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "NO_COVERAGE" });
    expect(off.uber.calls.quote).toHaveLength(0);
    const elsewhere = setup();
    elsewhere.memory.state.configs[0] = {
      provider: "uber_direct",
      enabled: true,
      regions: ["ON"],
      priority: 1,
    };
    await expect(elsewhere.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({
      code: "NO_COVERAGE",
    });
  });

  it("an outage or a provider slower than the time limit is UNAVAILABLE, and stores nothing", async () => {
    const down = setup();
    down.uber.control.quote = new Error("503");
    await expect(down.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const slow = setup();
    slow.uber.control.quote = () => new Promise(() => undefined);
    await expect(slow.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const unset = setup();
    unset.deps.providers = {};
    await expect(createHandlers(unset.deps).quote(QUOTE_INPUT, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    for (const t of [down, slow]) expect(t.memory.state.quotes).toHaveLength(0);
  });

  it("a quote already expired when it arrives is not offered", async () => {
    const t = setup();
    t.uber.control.quote = {
      providerQuoteId: "dqt_old",
      feeCents: 1,
      etaAt: at(40),
      expiresAt: at(0),
    };
    await expect(t.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("without the settings (the ETA tolerance) it refuses rather than guess, saying why", async () => {
    const t = setup();
    t.control.tolerance = new Error("no settings");
    await expect(t.h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.lines.join("\n")).toContain('"message":"settings_unreadable"');
    expect(t.lines.join("\n")).not.toContain('"message":"failed"');
  });

  it("without a configured provider (no Uber keys) it answers UNAVAILABLE as not configured, asking nothing", async () => {
    const t = setup();
    const h = createHandlers({ ...t.deps, providers: {} });
    await expect(h.quote(QUOTE_INPUT, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.lines.join("\n")).toContain('"message":"provider_not_configured"');
    expect(t.lines.join("\n")).not.toContain('"message":"failed"');
    expect(t.memory.state.events).toHaveLength(0);
  });

  it("refuses a malformed request without calling the provider", async () => {
    const t = setup();
    await expect(t.h.quote({ ...QUOTE_INPUT, orderValueCents: -1 }, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(t.h.quote(QUOTE_INPUT, { correlationId: "x" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(t.uber.calls.quote).toHaveLength(0);
  });
});
