import { USER_MESSAGING_ENTRYPOINT, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import { ERASURE_RETRY_SECONDS } from "../src/privacy";
import wranglerJsonc from "../wrangler.jsonc?raw";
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

  it("binds user-service's MessagingErasureApi, and only it, locally and in staging (D-119 item 2)", () => {
    const bound = [
      ...wranglerJsonc.matchAll(
        /"binding": "USER_SERVICE",\s*"service": "([^"]+)",\s*"entrypoint": "([^"]+)"/g,
      ),
    ].map((m) => [m[1], m[2]]);
    expect(bound).toEqual([
      ["heydovo-user-service", USER_MESSAGING_ENTRYPOINT.name],
      ["heydovo-user-service-staging", USER_MESSAGING_ENTRYPOINT.name],
    ]);
    expect("USER_SERVICE" in env).toBe(true);
  });

  const closing = (id?: string) => ({
    ...buildEnvelope(userServiceEvents["user.closed"], {
      data: {
        userId: "00000000-0000-7000-8000-00000000c105",
        mode: "delete",
        closedAt: new Date().toISOString(),
        erasureDueAt: new Date().toISOString(),
      },
      correlationId: "00000000-0000-7000-8000-0000000000c0",
      idempotencyKey: "close-key-0001",
      actor: { kind: "system" },
    }),
    ...(id === undefined ? {} : { id }),
  });

  /** One batch through the queue handler: what each message was told, in the order it was told. */
  async function consume(
    messages: { body: unknown; attempts?: number }[],
    bindings: unknown = env,
  ) {
    const outcomes: unknown[] = [];
    const batch = {
      messages: messages.map(({ body, attempts = 1 }, i) => ({
        id: `queue-message-${String(i)}`,
        timestamp: new Date(),
        body,
        attempts,
        ack: () => outcomes.push([i, "ack"]),
        retry: (options: unknown) => outcomes.push([i, options]),
      })),
      retryAll: () => outcomes.push("all"),
      ackAll: () => outcomes.push("all"),
    };
    // eslint-disable-next-line no-console
    const print = console.log;
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
      print(line);
    });
    try {
      await worker.queue(
        batch as unknown as MessageBatch,
        bindings as Env,
        ctx as unknown as ExecutionContext,
      );
    } finally {
      spy.mockRestore();
    }
    return { outcomes, lines };
  }

  const alertsFor = async (id: string) => {
    const { keys } = await env.OPS_KV.list({ prefix: `alert:messaging-gateway:${id}` });
    return Promise.all(keys.map((k) => env.OPS_KV.get(k.name)));
  };

  it.each([
    ["user-service not answering", env],
    ["no USER_SERVICE binding", { ...env, USER_SERVICE: undefined }],
  ])(
    "user.closed on the inbox goes to erasure: with %s it is retried, never acked",
    async (_name, bindings) => {
      const { outcomes, lines } = await consume(
        [{ body: closing() }, { body: { ...closing(), data: {} } }],
        bindings,
      );
      // A malformed one too, into the dead-letter queue.
      expect(outcomes).toEqual([
        [0, { delaySeconds: 900 }],
        [1, { delaySeconds: 900 }],
      ]);
      expect(lines.filter((l) => l.includes("erasure_target_unavailable"))).toEqual([
        expect.stringContaining('"code":"UNAVAILABLE"'),
      ]);
    },
  );

  it("a closing's retries are spaced out: 15 minutes, 1, 4 and 12 hours, then the dead-letter queue", async () => {
    expect(ERASURE_RETRY_SECONDS).toEqual([900, 3_600, 14_400, 43_200]);
    // One wait per retry the queue makes, here and in staging.
    const retries = [...wranglerJsonc.matchAll(/"max_retries": (\d+)/g)].map((m) => Number(m[1]));
    expect(retries).toEqual([ERASURE_RETRY_SECONDS.length, ERASURE_RETRY_SECONDS.length]);
    const id = "00000000-0000-7000-8000-00000000e001";
    for (const [i, delaySeconds] of ERASURE_RETRY_SECONDS.entries()) {
      const { outcomes } = await consume([{ body: closing(id), attempts: i + 1 }]);
      expect(outcomes).toEqual([[0, { delaySeconds }]]);
    }
    expect(await alertsFor(id)).toEqual([]);
  });

  it("the last delivery that fails tells staff, once per event, with no number and no user id", async () => {
    const id = "00000000-0000-7000-8000-00000000e002";
    for (let again = 0; again < 2; again += 1) {
      const { outcomes, lines } = await consume([{ body: closing(id), attempts: 5 }]);
      expect(outcomes).toEqual([[0, { delaySeconds: 0 }]]);
      expect(lines.find((l) => l.includes("erasure_gave_up"))).toContain('"level":"error"');
    }
    const records = await alertsFor(id);
    expect(records.map((r) => JSON.parse(r ?? "null") as unknown)).toEqual([
      {
        source: "messaging-gateway",
        kind: "erasure_gave_up",
        eventId: id,
        at: expect.any(String) as string,
      },
    ]);
  });

  it("an event with no readable id is told too, and none of its text reaches the alert", async () => {
    await consume([{ body: { type: "user.closed", id: "call +12045550123" }, attempts: 5 }]);
    const [record, ...more] = await alertsFor("queue-message-0");
    expect(more).toEqual([]);
    expect(JSON.parse(record ?? "null")).toEqual({
      source: "messaging-gateway",
      kind: "erasure_gave_up",
      at: expect.any(String) as string,
    });
  });

  it("an alert that cannot be written changes nothing: the event still goes to the dead-letter queue", async () => {
    const OPS_KV = { put: () => Promise.reject(new Error("KV down")) };
    const { outcomes, lines } = await consume([{ body: closing(), attempts: 5 }], {
      ...env,
      OPS_KV,
    });
    expect(outcomes).toEqual([[0, { delaySeconds: 0 }]]);
    expect(lines.join("\n")).toContain("alert_write_failed");
  });

  it("texts in a batch go before its closings, each acked or retried on its own", async () => {
    // A send the contract refuses: decided without a database.
    const send = { type: "message.send", data: {} };
    const { outcomes } = await consume([
      { body: closing() },
      { body: send },
      { body: closing(), attempts: 2 },
      { body: send, attempts: 5 },
    ]);
    expect(outcomes).toEqual([
      [1, { delaySeconds: 30 }],
      [3, { delaySeconds: 30 }],
      [0, { delaySeconds: 900 }],
      [2, { delaySeconds: 3_600 }],
    ]);
  });
});
