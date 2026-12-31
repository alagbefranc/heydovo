import { describe, expect, it } from "vitest";

import { EMBED_TRIES, runDaily, runEmbeddings } from "../src/jobs";
import { uuidv7 } from "../src/lib/ids";
import { DAY, fakeEmbedder, HOUR, key, listProduct, meta, MINUTE, must, setup } from "./helpers";
import type { FakeVendor, Setup } from "./helpers";

/**
 * Every embedding is a paid call. A listing that always fails must stop costing money, never hold
 * the others back, and never be paid for twice by two runs (the owner, 2026-12-23: no duplicates
 * and no loops).
 */
const logs = (t: Setup) => t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);

const run = (t: Setup) => runEmbeddings(t.deps, uuidv7());

/** The minute job for `ms`, a run every `step`; the times at which the embedder was called. */
async function runFor(t: Setup, calls: string[], ms: number, step = MINUTE) {
  const at: number[] = [];
  const start = t.now();
  for (let passed = 0; passed <= ms; passed += step) {
    const before = calls.length;
    await run(t);
    for (let i = before; i < calls.length; i += 1) at.push(t.now() - start);
    t.advance(step);
  }
  return at;
}

const edit = (t: Setup, v: FakeVendor, productId: string, name: string) =>
  t.h.upsertProduct(
    {
      actor: t.actorOf(v),
      productId,
      locationId: v.locationId,
      name,
      category: "groceries",
      priceCents: 899,
      taxCategory: "basic_grocery",
      inStock: true,
      idempotencyKey: key(),
    },
    meta(),
  );

describe("the embedding job stops paying for a listing that always fails", () => {
  it("tries five times, further and further apart, then never again", async () => {
    const embedder = fakeEmbedder({ fish: ["fish"] });
    const t = setup({ embedder });
    await listProduct(t, t.addVendor(), { name: "Fish" });
    embedder.fail = true;
    const at = await runFor(t, embedder.calls, 4 * DAY, 10 * MINUTE);
    expect(EMBED_TRIES).toBe(5);
    expect(at).toEqual([0, 10, 50, 210, 850].map((minutes) => minutes * MINUTE));
  });

  it("counts a call whose result cannot be saved: it was paid for", async () => {
    const embedder = fakeEmbedder({ fish: ["fish"] });
    const t = setup({ embedder });
    await listProduct(t, t.addVendor(), { name: "Fish" });
    const tx = t.deps.store.tx.bind(t.deps.store);
    t.deps.store.tx = (actor, work, mode) =>
      tx(
        actor,
        (q) => work({ ...q, putEmbedding: () => Promise.reject(new Error("no space")) }),
        mode,
      );
    await runFor(t, embedder.calls, 4 * DAY, 10 * MINUTE);
    expect(embedder.calls).toHaveLength(EMBED_TRIES);
    expect(t.memory.state.embeddings.size).toBe(0);
  });

  it("says so once, at the last try, with no word of the listing", async () => {
    const embedder = fakeEmbedder({ fish: ["fish"] });
    const t = setup({ embedder });
    await listProduct(t, t.addVendor(), { name: "Stockfish head" });
    embedder.fail = true;
    await runFor(t, embedder.calls, 4 * DAY, 10 * MINUTE);
    const gaveUp = logs(t).filter((l) => l["message"] === "embedding_given_up");
    expect(gaveUp).toHaveLength(1);
    expect(must(gaveUp[0])).toMatchObject({ level: "error", entity: "product" });
    expect(t.lines.join("\n")).not.toContain("Stockfish");
  });

  it("an edit gives the listing five new tries, not the old ones on top", async () => {
    const embedder = fakeEmbedder({ fish: ["fish"] });
    const t = setup({ embedder });
    const v = t.addVendor();
    const id = await listProduct(t, v, { name: "Fish" });
    embedder.fail = true;
    await runFor(t, embedder.calls, HOUR);
    embedder.calls.length = 0;
    await edit(t, v, id, "Fish, dried");
    await runFor(t, embedder.calls, 4 * DAY, 10 * MINUTE);
    expect(embedder.calls).toHaveLength(EMBED_TRIES);
    expect(embedder.calls.every((text) => text.includes("Fish, dried"))).toBe(true);
    // A later edit that works leaves nothing behind.
    embedder.fail = false;
    await edit(t, v, id, "Fish, smoked");
    await run(t);
    expect(t.memory.state.jobs).toEqual([]);
  });
});

/** An embedder that does what the test says at each paid call. */
const embedderThat = (embed: (text: string) => Promise<number[]>) => ({ model: "m", embed });
const gaveUp = (t: Setup) => logs(t).filter((l) => l["message"] === "embedding_given_up");

describe("nothing is paid for twice, or without end (D-252)", () => {
  it("a listing given up leaves no job behind, and a change starts again", async () => {
    const embedder = fakeEmbedder({ fish: ["fish"] });
    const t = setup({ embedder });
    const v = t.addVendor();
    const id = await listProduct(t, v, { name: "Fish" });
    embedder.fail = true;
    await runFor(t, embedder.calls, DAY, 10 * MINUTE);
    expect(embedder.calls).toHaveLength(EMBED_TRIES);
    expect(t.memory.state.jobs).toEqual([]);
    embedder.fail = false;
    await edit(t, v, id, "Fish, dried");
    await run(t);
    expect(t.memory.state.embeddings.size).toBe(1);
  });

  it("a listing whose run dies at every try is given up aloud, with no job left", async () => {
    const calls: string[] = [];
    let paid: () => void = () => undefined;
    // The run ends here for good, as when the Worker is stopped during the call.
    const embedder = embedderThat((text) => {
      calls.push(text);
      paid();
      return new Promise(() => undefined);
    });
    const t = setup({ embedder });
    const id = await listProduct(t, t.addVendor(), { name: "Stockfish head" });
    const start = t.now();
    while (t.now() - start < 4 * DAY) {
      const died = new Promise<void>((resolve) => {
        paid = resolve;
      });
      await Promise.race([run(t), died]);
      t.advance(10 * MINUTE);
    }
    expect(calls).toHaveLength(EMBED_TRIES);
    expect(gaveUp(t).map((l) => [l["level"], l["entity"], l["entityId"]])).toEqual([
      ["error", "product", id],
    ]);
    expect(t.lines.join("\n")).not.toContain("Stockfish");
    expect(t.memory.state.jobs).toEqual([]);
  });

  it("a listing is taken just before its own call, so a slow run holds none it has not reached", async () => {
    const calls: string[] = [];
    let second: Promise<number> | undefined;
    // Each call takes four minutes; a second run starts while the first is at its third listing.
    const embedder = embedderThat(async (text) => {
      calls.push(text);
      if (calls.length === 3) {
        t.advance(3 * MINUTE);
        second = run(t);
        await second;
        t.advance(MINUTE);
      } else if (second === undefined) t.advance(4 * MINUTE);
      return [1];
    });
    const t = setup({ embedder });
    const v = t.addVendor();
    for (let i = 0; i < 5; i += 1) await listProduct(t, v, { name: `Fish ${String(i)}` });
    await run(t);
    expect(calls.map((text) => text.slice(0, 6)).sort()).toEqual(
      [0, 1, 2, 3, 4].map((i) => `Fish ${String(i)}`),
    );
    expect(t.memory.state.embeddings.size).toBe(5);
    expect(t.memory.state.jobs).toEqual([]);
  });

  it("an answer that comes after a newer text's never replaces it", async () => {
    let id = "";
    let edited = false;
    const embedder = embedderThat(async (text) => {
      if (!edited) {
        edited = true;
        // The store changes the listing during the call, and the next minute's run is quicker.
        t.advance(MINUTE);
        await edit(t, v, id, "Fish, dried");
        await run(t);
      }
      return text.includes("dried") ? [2] : [1];
    });
    const t = setup({ embedder });
    const v = t.addVendor();
    id = await listProduct(t, v, { name: "Fish" });
    await run(t);
    expect(t.memory.state.embeddings.get(`product:${id}`)?.vector).toEqual([2]);
    expect(t.memory.state.jobs).toEqual([]);
  });
});

describe("one job a listing", () => {
  it("keeps one job for a listing changed many times, with no embedder too (the daily job)", async () => {
    const t = setup();
    const v = t.addVendor();
    const id = await listProduct(t, v, { name: "Fish" });
    for (let i = 0; i < 4; i += 1) {
      t.advance(1000);
      await edit(t, v, id, `Fish ${String(i)}`);
    }
    expect(t.memory.state.jobs).toHaveLength(5);
    const newest = Math.max(...t.memory.state.jobs.map((j) => j.requestedAt));
    await runDaily(t.deps, uuidv7());
    expect(t.memory.state.jobs.map((j) => j.requestedAt)).toEqual([newest]);
  });
});
