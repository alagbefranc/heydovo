import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import worker from "../src/index";
import { inbound, signedRequest } from "./helpers";

type In = Request<unknown, IncomingRequestCfProperties>;

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} };
const call = (request: Request, bindings: unknown = env) =>
  worker.fetch(request as In, bindings as Env, ctx as unknown as ExecutionContext);

describe("the Worker", () => {
  it("answers /health", async () => {
    const response = await call(new Request("https://gateway.test/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", service: "messaging-gateway" });
  });

  it("refuses other paths and methods", async () => {
    expect((await call(new Request("https://gateway.test/other"))).status).toBe(404);
    expect((await call(new Request("https://gateway.test/webhooks/messaging"))).status).toBe(405);
    expect(
      (await call(new Request("https://gateway.test/health", { method: "POST" }))).status,
    ).toBe(405);
  });

  it("refuses a badly signed webhook with the configured key, before any database work", async () => {
    const good = await signedRequest(inbound());
    const forged = new Request(good.url, {
      method: "POST",
      headers: {
        "telnyx-timestamp": String(Math.floor(Date.now() / 1000)),
        "telnyx-signature-ed25519": "AAAA",
      },
      body: inbound(),
    });
    expect((await call(forged)).status).toBe(401);
  });

  it("refuses to serve without its keys (fails closed, generic 503)", async () => {
    const bare = { ...(env as unknown as Record<string, unknown>), TELNYX_PUBLIC_KEY: undefined };
    const response = await call(new Request("https://gateway.test/health"), bare);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("TELNYX");
  });

  it("a queue batch without its config is retried in one way, never thrown", async () => {
    const bare = { ...(env as unknown as Record<string, unknown>), TELNYX_API_KEY: undefined };
    const retried: unknown[] = [];
    const batch = {
      messages: [],
      retryAll: (options: unknown) => retried.push(options),
      ackAll: () => undefined,
    };
    await worker.queue(
      batch as unknown as MessageBatch,
      bare as unknown as Env,
      ctx as unknown as ExecutionContext,
    );
    expect(retried).toEqual([{ delaySeconds: 30 }]);
  });
});
