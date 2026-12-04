import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { STORAGE_KEY, sealingKey, tokenKeeper } from "../src/token-cache";
import type { CachedToken, TokenSource } from "../src/token-cache";
import { UBER_TOKEN_URL, uberDirectAdapter } from "../src/uber-direct";
import { DROPOFF, PICKUP, START } from "./helpers";

/**
 * One Uber token for every isolate (D-127): the keeper in the UBER_TOKEN Durable Object, on that
 * object's real storage in the Workers runtime, and the adapter asking it. Uber's token endpoint
 * is replaced by a counter here (the real one is counted in test/integration).
 */

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const HOUR = 3_600_000;

async function inObject<R>(work: (storage: DurableObjectStorage) => Promise<R>): Promise<R> {
  const ns = env.UBER_TOKEN;
  const stub = ns.get(ns.idFromName(`test-${uuidv7()}`));
  return runInDurableObject(stub, (_instance, state) => work(state.storage));
}

function keeperOn(storage: DurableObjectStorage, key = randomKey()) {
  let clock = START;
  let minted = 0;
  const keeper = (k = key) =>
    tokenKeeper({
      storage,
      key: sealingKey(k),
      scope: "customer:client",
      now: () => clock,
      mint: async () => {
        minted += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          value: `token-${String(minted)}`,
          until: clock + 30 * 24 * HOUR,
          refreshAt: clock + 30 * 24 * HOUR - HOUR,
        };
      },
    });
  return {
    keeper,
    minted: () => minted,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("the token keeper (UBER_TOKEN Durable Object)", () => {
  it("many callers at once, at start and again at expiry, cause one token request each time", async () => {
    await inObject(async (storage) => {
      const t = keeperOn(storage);
      const k = t.keeper();
      const first = await Promise.all(Array.from({ length: 20 }, () => k.token()));
      expect(new Set(first.map((x) => x.value))).toEqual(new Set(["token-1"]));
      expect(t.minted()).toBe(1);
      t.advance(30 * 24 * HOUR - HOUR + 1);
      const again = await Promise.all(Array.from({ length: 20 }, () => k.token()));
      expect(new Set(again.map((x) => x.value))).toEqual(new Set(["token-2"]));
      expect(t.minted()).toBe(2);
    });
  });

  it("keeps it sealed in storage, read back after a restart; another key never opens it", async () => {
    await inObject(async (storage) => {
      const key = randomKey();
      const t = keeperOn(storage, key);
      await t.keeper().token();
      const stored = await storage.get<string>(STORAGE_KEY);
      expect(stored).toBeDefined();
      expect(stored).not.toContain("token-1");
      expect((await t.keeper().token()).value).toBe("token-1");
      expect(t.minted()).toBe(1);
      expect((await t.keeper(randomKey()).token()).value).toBe("token-2");
    });
  });

  it("a refused token is replaced once, however many callers report it", async () => {
    await inObject(async (storage) => {
      const t = keeperOn(storage);
      const k = t.keeper();
      await k.token();
      t.advance(60_000);
      const after = await Promise.all([k.token("token-1"), k.token("token-1")]);
      expect(after.map((x) => x.value)).toEqual(["token-2", "token-2"]);
      expect((await k.token("token-1")).value).toBe("token-2");
      expect(t.minted()).toBe(2);
    });
  });

  it("a failed refresh keeps the still-valid token; mints are at least a minute apart", async () => {
    await inObject(async (storage) => {
      let clock = START;
      let calls = 0;
      let failing = false;
      const k = tokenKeeper({
        storage,
        key: sealingKey(randomKey()),
        scope: "customer:client",
        now: () => clock,
        mint: () => {
          calls += 1;
          if (failing) return Promise.reject(new Error("token endpoint down"));
          return Promise.resolve({
            value: `token-${String(calls)}`,
            until: clock + 2 * HOUR,
            refreshAt: clock + HOUR,
          });
        },
      });
      await k.token();
      failing = true;
      clock += HOUR + 1;
      // The refresh fails: the old token, still valid, is answered.
      expect((await k.token()).value).toBe("token-1");
      // Within the minute after that failure nobody asks Uber again.
      expect((await k.token()).value).toBe("token-1");
      expect(calls).toBe(2);
      // A refused token within the minute after the last mint: not replaced, an error.
      await expect(k.token("token-1")).rejects.toThrow();
      expect(calls).toBe(2);
      clock += 60_001;
      failing = false;
      expect((await k.token()).value).toBe("token-3");
      // Past its end, a failed mint is an error, and again only once a minute.
      failing = true;
      clock += 2 * HOUR + 1;
      await expect(k.token()).rejects.toThrow();
      await expect(k.token()).rejects.toThrow();
      expect(calls).toBe(4);
    });
  });

  it("a sealing key that is not 32 bytes is refused", async () => {
    await expect(sealingKey(btoa("short"))).rejects.toThrow();
  });
});

describe("the adapter with a token source", () => {
  const quoteRequest = {
    pickup: PICKUP,
    dropoff: DROPOFF,
    orderValueCents: 4_250,
    readyAt: new Date(START + 600_000),
  };
  const QUOTE = {
    id: "dqt_fake1",
    fee: 799,
    currency: "cad",
    dropoff_eta: "2026-12-03T12:45:00Z",
    expires: "2026-12-03T12:15:00Z",
  };

  function adapterWith(source: TokenSource, answer: () => Response = () => Response.json(QUOTE)) {
    const urls: string[] = [];
    const auths: (string | null)[] = [];
    const adapter = uberDirectAdapter({
      clientId: "fake-client-id",
      clientSecret: "fake-client-secret",
      customerId: "6a8e5c1e-3f0a-4d2b-9c9e-1b2c3d4e5f60",
      now: () => START,
      tokenSource: source,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        urls.push(request.url);
        auths.push(request.headers.get("authorization"));
        return Promise.resolve(answer());
      },
    });
    return { adapter, urls, auths };
  }

  const token = (value: string): CachedToken => ({
    value,
    until: START + HOUR,
    refreshAt: START + HOUR / 2,
  });

  it("asks the source once for many calls at once, and never Uber's token endpoint itself", async () => {
    const asked: (string | undefined)[] = [];
    const t = adapterWith({
      token: (refused) => {
        asked.push(refused);
        return Promise.resolve(token("shared"));
      },
    });
    await Promise.all([t.adapter.quote(quoteRequest), t.adapter.quote(quoteRequest)]);
    expect(asked).toEqual([undefined]);
    expect(t.urls).not.toContain(UBER_TOKEN_URL);
    expect(t.auths).toEqual(["Bearer shared", "Bearer shared"]);
  });

  it("after a 401 it tells the source which token was refused", async () => {
    const asked: (string | undefined)[] = [];
    let refuse = true;
    const t = adapterWith(
      {
        token: (refused) => {
          asked.push(refused);
          return Promise.resolve(token(refused === undefined ? "old" : "new"));
        },
      },
      () => {
        if (refuse) {
          refuse = false;
          return Response.json({ code: "unauthorized" }, { status: 401 });
        }
        return Response.json(QUOTE);
      },
    );
    await expect(t.adapter.quote(quoteRequest)).rejects.toMatchObject({ kind: "rejected" });
    await t.adapter.quote(quoteRequest);
    expect(asked).toEqual([undefined, "old"]);
    expect(t.auths).toEqual(["Bearer old", "Bearer new"]);
  });

  it("a source that fails means nothing reached Uber: not_sent", async () => {
    const t = adapterWith({ token: () => Promise.reject(new Error("not configured")) });
    await expect(t.adapter.quote(quoteRequest)).rejects.toMatchObject({ kind: "not_sent" });
    expect(t.urls).toHaveLength(0);
  });
});
