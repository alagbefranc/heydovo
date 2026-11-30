import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import worker, { InternalApi } from "../src/index";
import { BaseEnv, checkEnv, EnvError, loadEnv, serviceNameOf } from "../src/lib/env";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";

const valid = { SERVICE_NAME: "worker-template", ENVIRONMENT: "staging" };
// A value shaped like a secret, to prove no problem message ever repeats what it was given.
const secretish = ["sk", "live", "x9QbT4fL2mZ8rW1v"].join("_");

const problemsOf = (env: unknown): readonly string[] => {
  try {
    checkEnv(BaseEnv, env);
  } catch (error) {
    if (error instanceof EnvError) return error.problems;
    throw error;
  }
  return [];
};

const quietLog = () => {
  const lines: string[] = [];
  return {
    lines,
    log: createLogger({
      service: "test",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    }),
  };
};

describe("checkEnv", () => {
  it("accepts a valid environment and fills in the defaults", () => {
    expect(checkEnv(BaseEnv, valid)).toEqual({ ...valid, LOG_LEVEL: "info" });
    expect(
      checkEnv(BaseEnv, {
        ...valid,
        LOG_LEVEL: "warn",
        SENTRY_DSN: "https://key@o1.ingest.sentry.io/1",
      }),
    ).toMatchObject({
      LOG_LEVEL: "warn",
    });
    expect(checkEnv(BaseEnv, { ...valid, SENTRY_DSN: "" })).toMatchObject({ SENTRY_DSN: "" });
  });

  it("ignores bindings and variables it does not know", () => {
    expect(checkEnv(BaseEnv, { ...valid, CONFIG_KV: {}, EXTRA: "x" })).toEqual({
      ...valid,
      LOG_LEVEL: "info",
    });
  });

  it.each([
    ["no SERVICE_NAME", { ENVIRONMENT: "staging" }, ["SERVICE_NAME: missing"]],
    ["an unknown ENVIRONMENT", { ...valid, ENVIRONMENT: "production" }, ["ENVIRONMENT: invalid"]],
    [
      "the retired dev ENVIRONMENT (D-053)",
      { ...valid, ENVIRONMENT: "dev" },
      ["ENVIRONMENT: invalid"],
    ],
    [
      "a malformed SERVICE_NAME",
      { ...valid, SERVICE_NAME: "Worker Template" },
      ["SERVICE_NAME: invalid"],
    ],
    ["an unknown LOG_LEVEL", { ...valid, LOG_LEVEL: "verbose" }, ["LOG_LEVEL: invalid"]],
    [
      "a plain-http SENTRY_DSN",
      { ...valid, SENTRY_DSN: "http://key@sentry.example/1" },
      ["SENTRY_DSN: invalid"],
    ],
    ["nothing at all", {}, ["ENVIRONMENT: missing", "SERVICE_NAME: missing"]],
    ["not an object", null, ["(env): invalid"]],
  ])("refuses %s, naming each variable", (_what, env, expected) => {
    expect(problemsOf(env)).toEqual(expected);
  });

  it("never repeats a value in its problems or its message", () => {
    const env = {
      ...valid,
      ENVIRONMENT: secretish,
      SENTRY_DSN: `http://${secretish}@sentry.example/1`,
    };
    let thrown: unknown;
    try {
      checkEnv(BaseEnv, env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EnvError);
    expect((thrown as Error).message).not.toContain(secretish);
    expect(JSON.stringify((thrown as EnvError).problems)).not.toContain(secretish);
  });
});

describe("loadEnv", () => {
  it("checks once per env object and returns the parsed values", () => {
    const { log } = quietLog();
    const env = { ...valid };
    expect(loadEnv(BaseEnv, env, log)).toEqual({ ...valid, LOG_LEVEL: "info" });
    env.ENVIRONMENT = "not-checked-again";
    expect(loadEnv(BaseEnv, env, log)).toEqual({ ...valid, LOG_LEVEL: "info" });
  });

  it("refuses with a generic 503, logs the variable names once and never the values", () => {
    const { lines, log } = quietLog();
    const env = { SERVICE_NAME: "worker-template", ENVIRONMENT: secretish };
    for (let i = 0; i < 2; i++) {
      expect(() => loadEnv(BaseEnv, env, log)).toThrow(
        expect.objectContaining({
          code: "UNAVAILABLE",
          status: 503,
          message: "Service temporarily unavailable",
        }),
      );
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ENVIRONMENT: invalid");
    expect(lines[0]).not.toContain(secretish);
  });
});

describe("serviceNameOf", () => {
  it("uses the name only when it is well formed", () => {
    expect(serviceNameOf(valid)).toBe("worker-template");
    expect(serviceNameOf({ SERVICE_NAME: secretish })).toBe("unknown");
    expect(serviceNameOf(undefined)).toBe("unknown");
  });
});

describe("a Worker with a bad environment refuses to serve", () => {
  const badEnv = { SERVICE_NAME: "worker-template", ENVIRONMENT: secretish } as unknown as Env;

  it("answers every HTTP request, /health included, with a generic 503", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = worker.fetch(new Request("https://worker.test/health"), badEnv);
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({
      error: { code: "UNAVAILABLE", message: "Service temporarily unavailable" },
    });
    expect(body).not.toContain("ENVIRONMENT");
    expect(body).not.toContain(secretish);
    const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("ENVIRONMENT: invalid");
    expect(logged).not.toContain(secretish);
  });

  it("refuses RPC calls too", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const api = new InternalApi(createExecutionContext(), badEnv);
    expect(() => api.ping({ correlationId: uuidv7(), message: "hello" })).toThrow(
      expect.objectContaining({ code: "UNAVAILABLE", status: 503 }),
    );
  });
});
