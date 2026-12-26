import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

/**
 * The counter's Durable Object in the real Workers runtime (Wrangler's own test server): calls made
 * at once over RPC, one object per name, the count kept when the object leaves memory, and deleted
 * by its alarm. The rule itself: test/code-cap.test.ts.
 */
const server = createTestHarness({
  root: new URL("..", import.meta.url).pathname,
  workers: [
    {
      config: {
        name: "code-cap-test",
        main: "test/code-cap-worker.ts",
        compatibility_date: "2026-11-01",
        durable_objects: { bindings: [{ name: "VP_CODE_CAP", class_name: "CodeCapObject" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["CodeCapObject"] }],
      },
    },
  ],
});
const worker = server.getWorker();
beforeAll(() => server.listen(), 60_000);
afterAll(() => server.close());

/** Tries made at once on one counter, and how many were let through. */
async function allowed(name: string, times: number, more = ""): Promise<unknown> {
  const answer = await worker.fetch(`/?name=${name}&times=${String(times)}${more}`);
  expect(answer.status).toBe(200);
  return answer.json();
}

describe("the counter's object", () => {
  it("lets ten of forty tries made at once through, and touches no other session", async () => {
    expect(await allowed("one", 40)).toBe(10);
    expect(await allowed("one", 1)).toBe(0);
    expect(await allowed("two", 1)).toBe(1);
  });

  it("frees one try given back", async () => {
    expect(await allowed("three", 1, "&right")).toBe(1);
    expect(await allowed("three", 40)).toBe(10);
  });

  it("still refuses after the object left memory", async () => {
    expect(await allowed("four", 10)).toBe(10);
    await worker.evictDurableObject("VP_CODE_CAP", { name: "four" });
    expect(await allowed("four", 1)).toBe(0);
  });

  it("keeps nothing once the hour is over", async () => {
    const tables = async (): Promise<unknown[]> => {
      const storage = await worker.getDurableObjectStorage("VP_CODE_CAP", { name: "five" });
      return storage.exec("SELECT name FROM sqlite_master");
    };
    // Tried two seconds short of an hour ago, so the object's own alarm rings in two seconds.
    expect(await allowed("five", 12, "&ms=-3598000")).toBe(10);
    expect(await tables()).not.toEqual([]);
    await expect.poll(tables, { timeout: 15_000, interval: 250 }).toEqual([]);
    expect(await allowed("five", 1)).toBe(1);
  }, 30_000);
});
