import { messagingGatewayMethods } from "@heydovo/contracts";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker, { AuthSecurityLookupApi } from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { lookupNumber } from "../src/lookup";
import type { LookupDeps } from "../src/lookup";
import type { Fetch } from "../src/telnyx-send";
import { FAKE_TELNYX_API_KEY } from "./fake-keys";
import { NOW, NUMBER, asWorkerd } from "./helpers";

const DAY = 86_400_000;

/** Telnyx stand-in: records each request and answers `status` with `body` (a string as is). */
function telnyx(status: number, body: unknown) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetcher: Fetch = (url, init) => {
    requests.push({ url, init });
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return Promise.resolve(new Response(text, { status }));
  };
  return { requests, fetcher: asWorkerd(fetcher) };
}

function deps(fetcher: Fetch, now = NOW) {
  const lines: string[] = [];
  const d: LookupDeps = {
    apiKey: FAKE_TELNYX_API_KEY,
    fetch: fetcher,
    now: () => now,
    holdHours: 72,
    log: createLogger({
      service: "messaging-gateway",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    }),
  };
  return { d, lines };
}

const ported = (portability: unknown) => ({
  data: { phone_number: NUMBER, country_code: "CA", portability },
});

async function run(status: number, body: unknown, now = NOW) {
  const t = telnyx(status, body);
  const { d, lines } = deps(t.fetcher, now);
  const out = await lookupNumber(d, NUMBER);
  return { out, lines, requests: t.requests };
}

describe("lookupNumber: the mapping", () => {
  it("a port within the hold is recent_change, kind port, changedAt the day at 00:00Z", async () => {
    const { out } = await run(200, ported({ ported_status: "Y", ported_date: "2026-12-01" }));
    expect(out).toEqual({
      status: "recent_change",
      kind: "port",
      changedAt: "2026-12-01T00:00:00.000Z",
      checkedAt: new Date(NOW).toISOString(),
    });
    expect(messagingGatewayMethods.lookupNumber.output.safeParse(out).success).toBe(true);
  });

  it("counts a port on day D as recent until D + 1 day + the hold, never less", async () => {
    const body = ported({ ported_status: "Y", ported_date: "2026-11-30" });
    const end = Date.UTC(2026, 10, 30) + DAY + 72 * 3_600_000;
    expect((await run(200, body, end - 1)).out.status).toBe("recent_change");
    expect((await run(200, body, end)).out).toEqual({
      status: "unavailable",
      checkedAt: new Date(end).toISOString(),
    });
  });

  it("an older port, or none, is unavailable, never no_recent_change: a SIM swap is invisible (D-115)", async () => {
    const old = await run(200, ported({ ported_status: "Y", ported_date: "2026-11-29" }));
    expect(old.out).toEqual({ status: "unavailable", checkedAt: new Date(NOW).toISOString() });
    const never = await run(200, ported({ ported_status: "N", ported_date: "" }));
    expect(never.out).toEqual({ status: "unavailable", checkedAt: new Date(NOW).toISOString() });
  });

  it.each([
    ["no portability", { data: { phone_number: NUMBER } }],
    ["portability null", ported(null)],
    ["ported Y with no date", ported({ ported_status: "Y" })],
    ["ported Y with an empty date", ported({ ported_status: "Y", ported_date: "" })],
    ["ported Y with an impossible date", ported({ ported_status: "Y", ported_date: "2026-02-30" })],
    [
      "ported Y with a date and time",
      ported({ ported_status: "Y", ported_date: "2026-12-01T10:00:00Z" }),
    ],
    ["an unknown ported_status", ported({ ported_status: "U", ported_date: "2026-12-01" })],
    ["an empty ported_status", ported({ ported_status: "", ported_date: "" })],
    ["no data", {}],
    ["data an array", { data: [] }],
    ["not JSON", "<html>oops</html>"],
  ])("%s is unavailable", async (_name, body) => {
    const { out } = await run(200, body);
    expect(out).toEqual({ status: "unavailable", checkedAt: new Date(NOW).toISOString() });
  });

  it.each([422, 400, 401, 403, 404, 429, 500, 503])("a %i is unavailable", async (status) => {
    const { out, lines } = await run(status, {
      errors: [{ code: "10015", detail: `${NUMBER} is a Canadian number` }],
    });
    expect(out).toEqual({ status: "unavailable", checkedAt: new Date(NOW).toISOString() });
    expect(lines.join("\n")).toContain(`"httpStatus":${status}`);
  });

  it("a 301 is unavailable and never followed: one request, to api.telnyx.com only", async () => {
    const { out, requests } = await run(301, "");
    expect(out).toEqual({ status: "unavailable", checkedAt: new Date(NOW).toISOString() });
    expect(requests.map((r) => new URL(r.url).host)).toEqual(["api.telnyx.com"]);
    expect(requests[0]?.init.redirect).toBe("manual");
  });

  it("a timeout or a lost connection is unavailable, never an error", async () => {
    for (const error of [new DOMException("timed out", "TimeoutError"), new TypeError("network")]) {
      const { d } = deps(() => Promise.reject(error));
      await expect(lookupNumber(d, NUMBER)).resolves.toEqual({
        status: "unavailable",
        checkedAt: new Date(NOW).toISOString(),
      });
    }
  });
});

describe("lookupNumber: the request", () => {
  it("GETs api.telnyx.com's number_lookup with the number URL-encoded, the key and a timeout", async () => {
    const { requests } = await run(200, ported({ ported_status: "N" }));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url).toBe("https://api.telnyx.com/v2/number_lookup/%2B12045550123");
    expect(request?.init.method).toBe("GET");
    expect(new Headers(request?.init.headers).get("authorization")).toBe(
      `Bearer ${FAKE_TELNYX_API_KEY}`,
    );
    expect(request?.init.signal).toBeInstanceOf(AbortSignal);
    expect(request?.init.redirect).toBe("manual");
  });

  it("logs the outcome only: never the number, the key or the body", async () => {
    const all: string[] = [];
    for (const [status, body] of [
      [200, ported({ ported_status: "Y", ported_date: "2026-12-01", carrier: "Secret Carrier" })],
      [422, { errors: [{ detail: `${NUMBER} is a Canadian number` }] }],
      [200, "not json Secret Carrier"],
    ] as const) {
      all.push(...(await run(status, body)).lines);
    }
    const text = all.join("\n");
    expect(all.length).toBeGreaterThanOrEqual(3);
    expect(text).not.toMatch(/5550123|Secret Carrier|Canadian|KEYfake/);
  });
});

describe("the AuthSecurityLookupApi entrypoint", () => {
  type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
  const meta = () => ({ correlationId: uuidv7() });
  async function call(input: unknown, m: unknown = meta()): Promise<unknown> {
    const fn = (exports as unknown as Record<string, Stub | undefined>)["AuthSecurityLookupApi"]?.[
      "lookupNumber"
    ];
    if (fn === undefined) throw new Error("no stub for AuthSecurityLookupApi");
    return await fn(input, m);
  }

  it("is for auth-security alone, exposing only lookupNumber; the default export has no RPC", () => {
    expect(messagingGatewayMethods.lookupNumber.callers).toEqual(["auth-security-service"]);
    const own = Object.getOwnPropertyNames(AuthSecurityLookupApi.prototype).filter(
      (k) => k !== "constructor",
    );
    expect(own).toEqual(["lookupNumber"]);
    expect("lookupNumber" in worker).toBe(false);
  });

  it("refuses a malformed input or meta with VALIDATION_FAILED", async () => {
    for (const [input, m] of [
      [{ phoneE164: "2045550123" }, meta()],
      [{ phoneE164: NUMBER, extra: 1 }, meta()],
      [{ phoneE164: NUMBER }, {}],
    ]) {
      await expect(call(input, m)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        status: 400,
      });
    }
  });

  it("answers unavailable over RPC when Telnyx cannot be reached, logging no number", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    // The test Worker's outbound fetch ends at a stub answering 599 (vitest.config.ts).
    const out = (await call({ phoneE164: NUMBER })) as { status: string };
    expect(out.status).toBe("unavailable");
    expect(messagingGatewayMethods.lookupNumber.output.safeParse(out).success).toBe(true);
    expect(lines.join("\n")).not.toMatch(/5550123/);
    vi.restoreAllMocks();
  });
});
