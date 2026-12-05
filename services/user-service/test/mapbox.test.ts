import { describe, expect, it } from "vitest";

import { createLogger } from "../src/lib/logger";
import { mapboxGeocoder, mapboxInit, mapboxUrl, MAPBOX_TIMEOUT_MS } from "../src/mapbox";
import { FAKE_MAPS_API_KEY } from "./fake-token";
import { ADDRESS, must } from "./helpers";

const TOKEN = FAKE_MAPS_API_KEY;

const feature = (overrides: Record<string, unknown> = {}, confidence = "exact") => ({
  type: "Feature",
  id: "dXJuOm1ieGFkcjp0ZXN0",
  geometry: { type: "Point", coordinates: [-97.1384, 49.8951] },
  properties: {
    mapbox_id: "dXJuOm1ieGFkcjp0ZXN0",
    feature_type: "address",
    full_address: "100 Main Street, Winnipeg, Manitoba R3C 1A1, Canada",
    coordinates: { longitude: -97.1384, latitude: 49.8951, accuracy: "rooftop" },
    match_code: { address_number: "matched", street: "matched", postcode: "matched", confidence },
    context: { country: { country_code: "CA", name: "Canada" } },
    ...overrides,
  },
});

function setup(respond: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = [];
  const lines: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // Built as workerd builds it, so an option the runtime refuses fails the test.
    const request = new Request(input, init);
    requests.push(request);
    return respond(request);
  }) as typeof fetch;
  const inner = mapboxGeocoder({ token: TOKEN, fetch: fakeFetch });
  const log = createLogger({
    service: "user-service",
    correlationId: "c",
    sink: (l) => lines.push(l),
  });
  const geocoder = {
    geocode: (address: typeof ADDRESS, language: "en" | "fr") =>
      inner.geocode(address, language, log),
  };
  return { geocoder, inner, requests, lines };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the Mapbox request (D-103)", () => {
  it("is a structured forward query in permanent mode, Canada only, in the person's language", () => {
    const url = new URL(mapboxUrl(ADDRESS, "fr", TOKEN));
    expect(url.origin + url.pathname).toBe("https://api.mapbox.com/search/geocode/v6/forward");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      address_line1: "100 Main St",
      place: "Winnipeg",
      region: "MB",
      postcode: "R3C 1A1",
      country: "ca",
      permanent: "true",
      autocomplete: "false",
      types: "address",
      limit: "1",
      language: "fr",
      access_token: TOKEN,
    });
  });

  it("builds an init workerd accepts: GET, redirect manual, a signal, no credentials in headers", () => {
    const init = mapboxInit(AbortSignal.timeout(MAPBOX_TIMEOUT_MS));
    const request = new Request(mapboxUrl(ADDRESS, "en", TOKEN), init);
    expect(request.method).toBe("GET");
    expect(request.redirect).toBe("manual");
    expect(init.signal).toBeDefined();
    expect([...request.headers.keys()]).toEqual(["accept"]);
  });
});

describe("the Mapbox geocoder", () => {
  it("answers the point and the place id of a confident Canadian address match", async () => {
    const t = setup(() => json({ type: "FeatureCollection", features: [feature()] }));
    await expect(t.geocoder.geocode(ADDRESS, "en")).resolves.toEqual({
      point: { lat: 49.8951, lng: -97.1384 },
      placeId: "dXJuOm1ieGFkcjp0ZXN0",
    });
    expect(t.requests).toHaveLength(1);
    expect(new URL(must(t.requests[0]).url).searchParams.get("language")).toBe("en");
  });

  it("answers the geocoded city and province from the match's context (D-141)", async () => {
    const t = setup(() =>
      json({
        type: "FeatureCollection",
        features: [
          feature({
            context: {
              country: { country_code: "CA" },
              region: { name: "Ontario", region_code: "ON" },
              place: { name: "Toronto" },
            },
          }),
        ],
      }),
    );
    await expect(t.geocoder.geocode(ADDRESS, "en")).resolves.toMatchObject({
      city: "Toronto",
      province: "ON",
    });
  });

  it("a place without a name or a null region code is still a match, with no city or province", async () => {
    const t = setup(() =>
      json({
        type: "FeatureCollection",
        features: [
          feature({
            context: { country: { country_code: "CA" }, region: { region_code: null }, place: {} },
          }),
        ],
      }),
    );
    const found = await t.geocoder.geocode(ADDRESS, "en");
    expect(found).toBeDefined();
    expect(found).not.toHaveProperty("city");
    expect(found).not.toHaveProperty("province");
  });

  it("a high-confidence match counts; medium, low, none, or not an address is no match", async () => {
    for (const [body, expected] of [
      [{ features: [feature({}, "high")] }, true],
      [{ features: [feature({}, "medium")] }, false],
      [{ features: [feature({}, "low")] }, false],
      [{ features: [] }, false],
      [{ features: [feature({ feature_type: "street" })] }, false],
      [{ features: [feature({ context: { country: { country_code: "US" } } })] }, false],
    ] as const) {
      const t = setup(() => json({ type: "FeatureCollection", ...body }));
      const found = await t.geocoder.geocode(ADDRESS, "en");
      expect(found !== undefined).toBe(expected);
    }
  });

  it("a non-2xx, a redirect, a garbled or oversized body, a network error or a timeout fails", async () => {
    const cases: (() => Response | Promise<Response>)[] = [
      () => json({ message: "Not Authorized - Invalid Token" }, 401),
      () => json({}, 429),
      () => json({}, 500),
      () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      () => json({ features: [], type: "FeatureCollection" }, 204),
      () => new Response("not json", { status: 200 }),
      () => json({ type: "FeatureCollection", features: [{ nonsense: true }] }),
      () => new Response("x".repeat(300_000), { status: 200 }),
      () => Promise.reject(new TypeError("network")),
    ];
    for (const respond of cases) {
      const t = setup(respond);
      await expect(t.geocoder.geocode(ADDRESS, "en")).rejects.toThrow();
    }
    const hanging = mapboxGeocoder({
      token: TOKEN,
      timeoutMs: 20,
      fetch: (input, init) => {
        const request = new Request(input, init);
        return new Promise<Response>((_, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
    });
    await expect(
      hanging.geocode(
        ADDRESS,
        "en",
        createLogger({ service: "user-service", correlationId: "c", sink: () => undefined }),
      ),
    ).rejects.toThrow();
  });

  it("refuses an oversized body by its length, and never buffers more than the cap", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const stream = (chunks: number) =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled > chunks) controller.close();
          else controller.enqueue(chunk);
        },
      });
    const declared = setup(
      () => new Response(stream(100), { status: 200, headers: { "content-length": "6553600" } }),
    );
    await expect(declared.geocoder.geocode(ADDRESS, "en")).rejects.toThrow();
    expect(pulled).toBeLessThanOrEqual(1);
    pulled = 0;
    const undeclared = setup(() => new Response(stream(100), { status: 200 }));
    await expect(undeclared.geocoder.geocode(ADDRESS, "en")).rejects.toThrow();
    expect(pulled).toBeLessThanOrEqual(4);
  });

  it("logs a failure under the request's own correlation id", async () => {
    const t = setup(() => json({}, 500));
    const lines: string[] = [];
    for (const correlationId of ["req-1", "req-2"]) {
      const log = createLogger({
        service: "user-service",
        correlationId,
        sink: (l) => lines.push(l),
      });
      await expect(t.inner.geocode(ADDRESS, "en", log)).rejects.toThrow();
    }
    expect(lines.map((l) => (JSON.parse(l) as { correlationId: string }).correlationId)).toEqual([
      "req-1",
      "req-2",
    ]);
  });

  it("never logs the token, the URL or the address", async () => {
    const t = setup(() => json({ message: "Not Authorized" }, 401));
    await expect(t.geocoder.geocode(ADDRESS, "en")).rejects.toThrow();
    const logged = t.lines.join("\n");
    expect(logged).toContain("geocode_failed");
    for (const secret of [TOKEN, "api.mapbox.com", "Main", "Winnipeg", "R3C"]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("an error it throws carries neither the token nor the address", async () => {
    const t = setup(() =>
      Promise.reject(new TypeError(`fetch failed: ${mapboxUrl(ADDRESS, "en", TOKEN)}`)),
    );
    const error = (await t.geocoder.geocode(ADDRESS, "en").catch((e: unknown) => e)) as Error;
    expect(`${error.name} ${error.message} ${String(error.stack)}`).not.toContain(TOKEN);
    expect(error.message).not.toContain("Main");
  });
});
