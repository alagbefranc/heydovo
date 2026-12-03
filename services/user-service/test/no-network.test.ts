import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { FAKE_MAPS_API_KEY } from "./fake-token";

/**
 * A local .dev.vars may hold the real Mapbox token. The test config replaces it with an obvious
 * fake and routes every outbound fetch to a stub (vitest.config.ts `outboundService`), so no test
 * can reach api.mapbox.com, even through the real Worker.
 */
describe("no real outbound call in tests (D-103)", () => {
  it("the Worker under test sees only the fake token", () => {
    expect((env as unknown as Record<string, unknown>)["MAPS_API_KEY"]).toBe(FAKE_MAPS_API_KEY);
  });

  it("a fetch to api.mapbox.com never leaves the machine", async () => {
    const response = await fetch(
      "https://api.mapbox.com/search/geocode/v6/forward?q=test&access_token=pk.not-real",
    );
    expect(response.status).toBe(599);
    expect(await response.text()).toBe("outbound blocked in tests");
  });

  it("the Worker's own fetch handler is reachable without any outbound call", async () => {
    const response = await exports.default.fetch("https://user-service.test/health");
    expect(response.status).toBe(200);
  });
});
