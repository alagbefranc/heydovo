import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { BACKUP_ENTRYPOINTS, EraseCopiesInput } from "@heydovo/contracts";
import wranglerJsonc from "../wrangler.jsonc?raw";
import * as entry from "../src/index";
import { backupBucketFor, type BackupEnv, runScheduled, SCHEDULE } from "../src/run";
import {
  type BackupBucket,
  BATCH,
  copyKey,
  eraseCopies,
  keyHash,
  PASS_GAP_MS,
  runBatch,
  type SourceBucket,
  stateKey,
  type StateStore,
  sweepErased,
  tombstoneKey,
} from "../src/copies";

const t0 = new Date("2026-12-01T02:00:00Z");
/** What the fake buckets record as an object's upload time. */
const clock = { now: t0 };
const later = (ms: number): Date => new Date(t0.getTime() + ms);

/** An original bucket: pages of at most `limit`, conditional gets, and no way to write or delete. */
function sourceBucket(files: Record<string, string>) {
  const data = new Map(Object.entries(files));
  const etags = new Map([...data.keys()].map((key) => [key, `e-${data.get(key) ?? ""}`]));
  const source: SourceBucket & { data: Map<string, string>; etags: Map<string, string> } = {
    data,
    etags,
    list: ({ cursor, limit = 1000 }) => {
      const keys = [...data.keys()].sort();
      const start = cursor === undefined ? 0 : Number(cursor);
      const slice = keys.slice(start, start + limit);
      const next = start + slice.length;
      return Promise.resolve({
        objects: slice.map((key) => ({ key, etag: etags.get(key) ?? "" })),
        truncated: next < keys.length,
        ...(next < keys.length ? { cursor: String(next) } : {}),
      });
    },
    get: (key, { onlyIf }) => {
      const value = data.get(key);
      if (value === undefined) return Promise.resolve(null);
      if (etags.get(key) !== onlyIf.etagMatches) return Promise.resolve({});
      return Promise.resolve({ body: new Blob([value]).stream() });
    },
  };
  for (const forbidden of ["put", "delete"]) {
    Object.defineProperty(source, forbidden, {
      get: () => {
        throw new Error(`${forbidden} on an original bucket`);
      },
    });
  }
  return source;
}

function backupBucket(
  hooks: { onPut?: (key: string) => void; failPut?: string; pageSize?: number } = {},
) {
  const data = new Map<string, string>();
  const uploaded = new Map<string, Date>();
  const bucket: BackupBucket & { data: Map<string, string> } = {
    data,
    head: (key) => Promise.resolve(data.has(key) ? {} : null),
    put: async (key, value) => {
      if (hooks.failPut !== undefined && key.includes(hooks.failPut)) throw new Error("put failed");
      data.set(key, typeof value === "string" ? value : await new Response(value).text());
      uploaded.set(key, clock.now);
      hooks.onPut?.(key);
      return {};
    },
    list: ({ prefix, cursor, limit = 1000 }) => {
      // Like R2's, the cursor is a position after a key, so deleting while listing skips nothing.
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
      const remaining = cursor === undefined ? keys : keys.filter((key) => key > cursor);
      const slice = remaining.slice(0, Math.min(limit, hooks.pageSize ?? 1000));
      const truncated = remaining.length > slice.length;
      return Promise.resolve({
        objects: slice.map((key) => ({ key, uploaded: uploaded.get(key) ?? clock.now })),
        truncated,
        ...(truncated ? { cursor: slice[slice.length - 1] ?? "" } : {}),
      });
    },
    delete: (keys) => {
      for (const key of typeof keys === "string" ? [keys] : keys) data.delete(key);
      return Promise.resolve();
    },
  };
  return bucket;
}

function memoryStore(): StateStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: (key) => Promise.resolve(data.get(key) ?? null),
    put: (key, value) => {
      data.set(key, value);
      return Promise.resolve();
    },
  };
}

const copies = (bucket: { data: Map<string, string> }): string[] =>
  [...bucket.data.keys()].filter((key) => key.startsWith("copies/"));

describe("runBatch", () => {
  it("works through a large bucket in batches, then waits until the next pass is due", async () => {
    const files = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}`, `${i}`]));
    const source = sourceBucket(files);
    const backup = backupBucket();
    const store = memoryStore();
    const runs = [];
    do {
      runs.push(await runBatch("docs", source, backup, store, t0));
    } while (!runs[runs.length - 1]?.passComplete && runs.length < 10);
    expect(runs.map((r) => r.copied)).toEqual([BATCH, BATCH, BATCH, 200 - 3 * BATCH]);
    expect(runs.map((r) => r.passComplete)).toEqual([false, false, false, true]);
    expect(copies(backup)).toHaveLength(200);

    expect(await runBatch("docs", source, backup, store, later(60_000))).toMatchObject({
      ran: false,
    });
    const next = await runBatch("docs", source, backup, store, later(PASS_GAP_MS + 1));
    expect(next).toMatchObject({ ran: true, copied: 0 });
    expect(JSON.parse(store.data.get(stateKey("docs")) ?? "{}")).toMatchObject({ failures: 0 });
  });

  it("counts a failing object and copies the rest; the pass still completes", async () => {
    const source = sourceBucket({ a: "1", b: "2", c: "3" });
    const failing = await keyHash("b");
    const backup = backupBucket({ failPut: failing });
    const store = memoryStore();
    expect(await runBatch("docs", source, backup, store, t0)).toMatchObject({
      copied: 2,
      failed: 1,
      passComplete: true,
    });
    expect(JSON.parse(store.data.get(stateKey("docs")) ?? "{}")).toMatchObject({
      lastFailures: 1,
      lastCompleteAt: t0.toISOString(),
    });
  });

  it("keeps the copy when an original is deleted by mistake, and a good copy when it is overwritten", async () => {
    const source = sourceBucket({ "v1/licence.pdf": "a" });
    const backup = backupBucket();
    const store = memoryStore();
    await runBatch("docs", source, backup, store, t0);
    source.data.set("v1/licence.pdf", "corrupt");
    source.etags.set("v1/licence.pdf", "e-corrupt");
    await runBatch("docs", source, backup, store, later(PASS_GAP_MS));
    source.data.delete("v1/licence.pdf");
    await runBatch("docs", source, backup, store, later(2 * PASS_GAP_MS));
    expect(backup.data.get(await copyKey("v1/licence.pdf", "e-a"))).toBe("a");
    expect(backup.data.get(await copyKey("v1/licence.pdf", "e-corrupt"))).toBe("corrupt");
  });

  it("copies only the version it listed: one changed since is left for the next pass", async () => {
    const source = sourceBucket({ a: "1" });
    const realList = source.list.bind(source);
    source.list = async (options) => {
      const page = await realList(options);
      source.data.set("a", "2");
      source.etags.set("a", "e-2");
      return page;
    };
    const backup = backupBucket();
    expect(await runBatch("docs", source, backup, memoryStore(), t0)).toMatchObject({ copied: 0 });
    expect(copies(backup)).toEqual([]);
  });

  it("a cursor R2 no longer accepts restarts the pass instead of failing every run", async () => {
    const files = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, `${i}`]));
    const source = sourceBucket(files);
    const store = memoryStore();
    const backup = backupBucket();
    await runBatch("docs", source, backup, store, t0);
    const realList = source.list.bind(source);
    source.list = (options) =>
      options.cursor === undefined ? realList(options) : Promise.reject(new Error("bad cursor"));
    await expect(runBatch("docs", source, backup, store, later(600_000))).rejects.toThrow();
    expect(await runBatch("docs", source, backup, store, later(1_200_000))).toMatchObject({
      ran: true,
    });
  });

  it("keeps the original's metadata, and the key too when it fits R2's limit", async () => {
    const backup = backupBucket();
    const source = sourceBucket({ short: "1", [`v1/${"y".repeat(1000)}`]: "2" });
    const puts: Record<string, string>[] = [];
    const realPut = backup.put.bind(backup);
    backup.put = (key, value, options) => {
      puts.push(options?.customMetadata ?? {});
      return realPut(key, value, options);
    };
    const realGet = source.get.bind(source);
    source.get = async (key, options) => {
      const found = await realGet(key, options);
      return found === null ? null : { ...found, customMetadata: { note: "z".repeat(1200) } };
    };
    await runBatch("docs", source, backup, memoryStore(), t0);
    expect(puts.find((m) => m["backup-of"] === "short")?.["note"]).toHaveLength(1200);
    expect(puts.some((m) => m["backup-of"] === undefined && m["note"] !== undefined)).toBe(true);
  });

  it("keeps copy keys short whatever the original's length", async () => {
    const long = `v1/${"x".repeat(1000)}`;
    const backup = backupBucket();
    await runBatch("docs", sourceBucket({ [long]: "1" }), backup, memoryStore(), t0);
    expect(copies(backup)[0]?.length).toBeLessThan(120);
  });
});

describe("erasure", () => {
  it("removes every copy of a key and only that key's", async () => {
    const source = sourceBucket({ "v1/a": "1", "v1/ab": "2" });
    const backup = backupBucket();
    const store = memoryStore();
    await runBatch("docs", source, backup, store, t0);
    source.data.set("v1/a", "1b");
    source.etags.set("v1/a", "e-1b");
    await runBatch("docs", source, backup, store, later(PASS_GAP_MS));
    expect(await eraseCopies(backup, ["v1/a"])).toBe(2);
    expect(copies(backup)).toEqual([await copyKey("v1/ab", "e-2")]);
    expect(backup.data.has(await tombstoneKey("v1/a"))).toBe(true);
  });

  it("a copy written while its key is erased is taken back out at once", async () => {
    const source = sourceBucket({ "v1/a": "1" });
    const target = await copyKey("v1/a", "e-1");
    const tomb = await tombstoneKey("v1/a");
    const backup = backupBucket({
      onPut: (key) => {
        if (key === target) backup.data.set(tomb, "now");
      },
    });
    expect(await runBatch("docs", source, backup, memoryStore(), t0)).toMatchObject({ copied: 0 });
    expect(copies(backup)).toEqual([]);
  });

  it("a copy left behind by a run cut off mid-copy is removed by the next run's sweep", async () => {
    const backup = backupBucket();
    backup.data.set(await tombstoneKey("v1/a"), "then");
    backup.data.set(await copyKey("v1/a", "e-1"), "left behind");
    expect(await sweepErased(backup, t0)).toBe(1);
    expect(copies(backup)).toEqual([]);
  });

  it("the sweep reads every page of tombstones, and skips those swept long ago", async () => {
    const backup = backupBucket({ pageSize: 2 });
    for (let i = 0; i < 7; i += 1) {
      backup.data.set(await tombstoneKey(`k${i}`), "then");
      backup.data.set(await copyKey(`k${i}`, "e"), "left behind");
    }
    expect(await sweepErased(backup, t0)).toBe(7);
    backup.data.set(await copyKey("k1", "e2"), "older leftover");
    expect(await sweepErased(backup, later(3 * 3_600_000))).toBe(0);
  });

  it("erasing a key with many copies deletes every page of them", async () => {
    const backup = backupBucket({ pageSize: 2 });
    for (let i = 0; i < 5; i += 1) backup.data.set(await copyKey("v1/a", `e${i}`), `${i}`);
    expect(await eraseCopies(backup, ["v1/a"])).toBe(5);
  });

  it("an erased key is not copied again while its tombstone lasts", async () => {
    const backup = backupBucket();
    await eraseCopies(backup, ["v1/a"]);
    expect(
      await runBatch("docs", sourceBucket({ "v1/a": "1" }), backup, memoryStore(), t0),
    ).toMatchObject({ copied: 0 });
  });

  it("each entrypoint reaches only its own backup bucket", () => {
    const fake = (name: string) => ({ name }) as unknown as R2Bucket;
    const buckets = {
      DOCS: fake("docs"),
      EVIDENCE: fake("evidence"),
      DOCS_BACKUP: fake("docs-backup"),
      EVIDENCE_BACKUP: fake("evidence-backup"),
      OPS_KV: {} as KVNamespace,
    } satisfies BackupEnv;
    expect(backupBucketFor("DocsCopiesApi", buckets)).toBe(buckets.DOCS_BACKUP);
    expect(backupBucketFor("EvidenceCopiesApi", buckets)).toBe(buckets.EVIDENCE_BACKUP);
  });

  it("takes 1 to 100 exact keys and an idempotency key", () => {
    const ok = { keys: ["v1/a"], idempotencyKey: "erase-user-123" };
    expect(EraseCopiesInput.parse(ok)).toEqual(ok);
    for (const bad of [
      { keys: [], idempotencyKey: "erase-user-123" },
      { keys: Array.from({ length: 101 }, (_, i) => `k${i}`), idempotencyKey: "erase-user-123" },
      { keys: ["v1/a\n"], idempotencyKey: "erase-user-123" },
      { keys: ["v1/a"] },
      { keys: ["v1/a"], idempotencyKey: "erase-user-123", prefix: "" },
    ]) {
      expect(() => EraseCopiesInput.parse(bad)).toThrow();
    }
  });
});

describe("runScheduled", () => {
  it("one bucket failing never stops the other", async () => {
    const broken = {
      list: () => Promise.reject(new Error("R2 down")),
    } as unknown as R2Bucket;
    const docs = sourceBucket({ a: "1" });
    const docsBackup = backupBucket();
    const store = memoryStore();
    await runScheduled(
      {
        DOCS: docs as unknown as R2Bucket,
        DOCS_BACKUP: docsBackup as unknown as R2Bucket,
        EVIDENCE: broken,
        EVIDENCE_BACKUP: backupBucket() as unknown as R2Bucket,
        OPS_KV: store as unknown as KVNamespace,
      },
      t0,
    );
    expect(copies(docsBackup)).toHaveLength(1);
    expect(store.data.has(stateKey("docs"))).toBe(true);
  });
});

describe("with real R2 and KV (the Workers runtime's local buckets)", () => {
  const backupEnv: BackupEnv = env;

  it("a scheduled run copies with the original's metadata, records the pass, and erasure removes it", async () => {
    await backupEnv.DOCS.put("v1/real.pdf", "real bytes", {
      httpMetadata: { contentType: "application/pdf" },
    });
    await runScheduled(backupEnv, t0);
    const listed = await backupEnv.DOCS_BACKUP.list({
      prefix: "copies/",
      include: ["customMetadata"],
    });
    expect(listed.objects).toHaveLength(1);
    const copy = await backupEnv.DOCS_BACKUP.get(listed.objects[0]?.key ?? "");
    expect(await copy?.text()).toBe("real bytes");
    expect(copy?.httpMetadata?.contentType).toBe("application/pdf");
    expect(copy?.customMetadata?.["backup-of"]).toBe("v1/real.pdf");
    const state: unknown = JSON.parse((await backupEnv.OPS_KV.get(stateKey("docs"))) ?? "{}");
    expect(state).toMatchObject({ lastCompleteAt: t0.toISOString(), lastFailures: 0 });

    expect(await eraseCopies(backupEnv.DOCS_BACKUP, ["v1/real.pdf"])).toBe(1);
    expect((await backupEnv.DOCS_BACKUP.list({ prefix: "copies/" })).objects).toHaveLength(0);
    // The original is untouched by both.
    expect(await (await backupEnv.DOCS.get("v1/real.pdf"))?.text()).toBe("real bytes");
  });
});

describe("worker", () => {
  it("the entry module exports the handlers and the two entrypoints, and nothing else", () => {
    // Local workerd refused to start the Worker while it also exported a string.
    expect(Object.keys(entry).sort()).toEqual([
      ...Object.keys(BACKUP_ENTRYPOINTS).sort(),
      "default",
    ]);
  });

  it("answers only /health over HTTP", () => {
    expect(entry.default.fetch(new Request("https://x/health")).status).toBe(200);
    expect(entry.default.fetch(new Request("https://x/copies/a")).status).toBe(404);
  });

  it("the schedule in wrangler.jsonc is the one the code runs", () => {
    expect(wranglerJsonc).toContain(`"${SCHEDULE}"`);
  });
});
