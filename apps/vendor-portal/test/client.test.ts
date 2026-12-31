import { afterEach, describe, expect, it, vi } from "vitest";

import { dropCalls, post, refusalOf } from "../src/lib/client";

describe("refusalOf: a refusal's code and the id support can find it by", () => {
  const id = "7f3c2a10-9b1e-4c57-8a40-1d2e3f4a5b6c";

  it("reads both from the error body", () => {
    expect(refusalOf({ error: { code: "UNAVAILABLE", requestId: id } })).toEqual({
      code: "UNAVAILABLE",
      requestId: id,
    });
  });

  it("reads anything it cannot parse as UNAVAILABLE with no id", () => {
    for (const body of [null, "nope", {}, { error: null }, { error: { code: 7, requestId: 7 } }]) {
      expect(refusalOf(body)).toEqual({ code: "UNAVAILABLE", requestId: undefined });
    }
  });

  it("drops an id that is not a short plain token (it is shown on the page)", () => {
    for (const requestId of ["", "a b", "<b>x</b>", "x".repeat(65)]) {
      expect(refusalOf({ error: { code: "UNAVAILABLE", requestId } }).requestId).toBeUndefined();
    }
  });
});

describe("a refusal that says when to come back", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives the page the seconds, and nothing when the header is missing or not a number", async () => {
    const refusal = async (headers: HeadersInit): Promise<unknown> => {
      const body = { error: { code: "TOO_MANY_CODES", requestId: "r-1" } };
      vi.stubGlobal("fetch", () => Promise.resolve(Response.json(body, { status: 429, headers })));
      return post("/auth/step-up");
    };
    const plain = { ok: false, status: 429, code: "TOO_MANY_CODES", requestId: "r-1" };
    expect(await refusal({ "retry-after": "3600" })).toEqual({ ...plain, retryAfterS: 3_600 });
    for (const odd of ["", "soon", "-5", "1.5", "9".repeat(9), "Fri, 25 Dec 2026 18:00:00 GMT"])
      expect(await refusal({ "retry-after": odd }), odd).toEqual(plain);
    expect(await refusal({})).toEqual(plain);
  });
});

describe("dropCalls: signing out leaves no call on its way (a late reply could set cookies again)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends no store call after it either, until the page is shown again", async () => {
    const shown: (() => void)[] = [];
    const sent: string[] = [];
    vi.stubGlobal("window", {
      addEventListener: (type: string, run: () => void) => {
        if (type === "pageshow") shown.push(run);
      },
    });
    vi.stubGlobal("fetch", (path: string) => {
      sent.push(path);
      return Promise.resolve(Response.json({ ok: true }));
    });
    const answered = vi.fn();
    dropCalls();
    // The orders list's timer goes on until the page has gone.
    void post("/api/order-booking-service/listVendorOrders").then(answered);
    await post("/auth/sign-out");
    expect(sent).toEqual(["/auth/sign-out"]);
    expect(answered).not.toHaveBeenCalled();
    // Back to the page from the browser's memory: it asks again, and is told the session is over.
    for (const run of shown) run();
    await post("/api/vendor-service/getVendor");
    expect(sent).toEqual(["/auth/sign-out", "/api/vendor-service/getVendor"]);
  });

  it("aborts what is on its way, never answers it, and lets the next call through", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
      const { signal } = init;
      if (!(signal instanceof AbortSignal)) throw new Error("no signal");
      signals.push(signal);
      if (signals.length > 1) return Promise.resolve(Response.json({ ok: true }));
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    });
    const answered = vi.fn();
    void post("/api/order-booking-service/listVendorOrders").then(answered);
    dropCalls();
    expect(signals[0]?.aborted).toBe(true);
    expect(await post("/auth/sign-out")).toEqual({ ok: true, status: 200, body: { ok: true } });
    expect(signals[1]?.aborted).toBe(false);
    // The page is leaving: a dropped call must not paint "we can't reach your store" on the way out.
    expect(answered).not.toHaveBeenCalled();
  });

  it("says the person is the store's owner only when the Worker's header does", async () => {
    const header = async (value?: string): Promise<unknown> => {
      const headers = value === undefined ? {} : { "x-vp-owner": value };
      vi.stubGlobal("fetch", () => Promise.resolve(Response.json({}, { headers })));
      const answer = await post("/auth/sign-out");
      return answer.ok && answer.isOwner === true;
    };
    expect(await header("1")).toBe(true);
    for (const value of [undefined, "", "0", "true"]) expect(await header(value)).toBe(false);
  });
});
