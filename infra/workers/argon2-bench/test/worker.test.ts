import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import worker, {
  HASHES_PER_REQUEST,
  PARAMS,
  runBenchmark,
  tokenMatches,
  VECTOR,
} from "../src/index";

const TOKEN = (env as { BENCH_TOKEN: string }).BENCH_TOKEN;

function run(init: RequestInit = {}, path = "/run"): Promise<Response> {
  return worker.fetch(new Request(`https://argon2-bench-staging.heydovo.com${path}`, init), env);
}

describe("the stored regression vector (D-082 item 2)", () => {
  it("@phi-ag/argon2 reproduces it at the PIN parameters", async () => {
    expect(PARAMS).toMatchObject({
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
      hashLength: 32,
    });
    expect(VECTOR.hex).toBe("050c1c8d6173440235435e8f0e3e794bf41069966a6fa2fb95d2a2b220f61d52");
    const result = await runBenchmark();
    expect(result).toMatchObject({ hashes: HASHES_PER_REQUEST, vectorMatches: true });
    // About 19 MiB for m=19456 KiB, plus the allocator's own pages.
    expect(result.wasmMemoryBytes).toBeGreaterThanOrEqual(19456 * 1024);
    expect(result.isolate).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("locked from the public", () => {
  it("answers 404 without the token, with a wrong one, or with a short configured one", async () => {
    expect((await run()).status).toBe(404);
    expect((await run({ headers: { "x-bench-token": "wrong" } })).status).toBe(404);
    expect((await run({ headers: { "x-bench-token": `${TOKEN}x` } })).status).toBe(404);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches("short", "short")).toBe(false);
    expect(tokenMatches(TOKEN, null)).toBe(false);
  });

  it("answers 404 on any other path or method, even with the token", async () => {
    const headers = { "x-bench-token": TOKEN };
    expect((await run({ headers }, "/")).status).toBe(404);
    expect((await run({ headers }, "/run/extra")).status).toBe(404);
    expect((await run({ headers, method: "POST" })).status).toBe(404);
  });

  it("does the fixed work with the token, whatever else the request sends", async () => {
    const response = await run({ headers: { "x-bench-token": TOKEN } }, "/run?n=1000");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, hashes: 3, vectorMatches: true });
  });
});

describe("wrangler.jsonc", () => {
  it("has no bindings, no workers.dev address, no dev script and a CPU limit", () => {
    for (const key of ["kv_namespaces", "r2_buckets", "hyperdrive", "services", "queues", "vars"]) {
      expect(wranglerJsonc).not.toContain(`"${key}"`);
    }
    expect(wranglerJsonc).toContain('"workers_dev": false');
    expect(wranglerJsonc.match(/"cpu_ms": 600/g)).toHaveLength(2);
  });
});
