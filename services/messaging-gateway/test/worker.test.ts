import { userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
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

  it("without Blooio's secret its route does not exist, whatever the method (D-162)", async () => {
    expect(
      (await call(new Request("https://gateway.test/webhooks/blooio", { method: "POST" }))).status,
    ).toBe(404);
    expect((await call(new Request("https://gateway.test/webhooks/blooio"))).status).toBe(404);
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

  it("user.closed on the inbox goes to erasure: the stand-in fails closed, retried later, nothing answered", async () => {
    const closed = buildEnvelope(userServiceEvents["user.closed"], {
      data: {
        userId: "00000000-0000-7000-8000-00000000c105",
        mode: "delete",
        closedAt: new Date().toISOString(),
        erasureDueAt: new Date().toISOString(),
      },
      correlationId: "00000000-0000-7000-8000-0000000000c0",
      idempotencyKey: "close-key-0001",
      actor: { kind: "system" },
    });
    const outcomes: unknown[] = [];
    const message = (body: unknown) => ({
      body,
      attempts: 1,
      ack: () => outcomes.push("ack"),
      retry: (options: unknown) => outcomes.push(options),
    });
    const batch = {
      messages: [message(closed), message({ ...closed, data: {} })],
      retryAll: () => undefined,
      ackAll: () => undefined,
    };
    await worker.queue(batch as unknown as MessageBatch, env, ctx as unknown as ExecutionContext);
    // Erasure retries are spaced (ERASURE_RETRY_SECONDS); a malformed one too, into the DLQ.
    expect(outcomes).toEqual([{ delaySeconds: 900 }, { delaySeconds: 900 }]);
  });
});
