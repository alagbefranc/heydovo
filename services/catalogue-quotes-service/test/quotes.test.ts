import { catalogueQuotesMethods, userServiceEvents, vendorServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { handleEvent } from "../src/events";
import { runDaily, runMinute } from "../src/jobs";
import { uuidv7 } from "../src/lib/ids";
import { createQuoteRequest } from "../src/quotes";
import type { Tx } from "../src/store";
import { TRY_JOBS } from "../src/tries";
import { DAY, HOUR, key, listProduct, meta, MINUTE, must, setup } from "./helpers";

async function requested(t: ReturnType<typeof setup>, userId = uuidv7()) {
  const v = t.addVendor({ kind: "service" });
  const out = (await t.h.createQuoteRequest(
    {
      userId,
      vendorId: v.vendorId,
      description: "Water under the kitchen sink, call 204-555-0142",
      photoKeys: ["inbound/abc/1"],
      idempotencyKey: key(),
    },
    meta(),
  )) as { quoteId: string; status: string };
  return { v, userId, quoteId: out.quoteId };
}

const submit = (
  t: ReturnType<typeof setup>,
  v: Parameters<typeof t.actorOf>[0],
  quoteId: string,
  over = {},
) =>
  t.h.submitQuote(
    {
      quoteId,
      actor: t.actorOf(v),
      amountCents: 24000,
      validUntil: new Date(t.now() + DAY).toISOString(),
      note: "Includes parts",
      idempotencyKey: key(),
      ...over,
    },
    meta(),
  );

describe("the quote lifecycle: request → quote → accept", () => {
  it("each step publishes its event, with no description, photo or note in it", async () => {
    const t = setup();
    const { v, userId, quoteId } = await requested(t);
    expect(t.events("quote.requested").map((e) => e.data)).toEqual([
      { quoteId, userId, vendorId: v.vendorId },
    ]);
    const sent = await submit(t, v, quoteId);
    expect(sent).toMatchObject({ quoteId, status: "quoted", amountCents: 24000 });
    const accepted = await t.h.acceptQuote({ userId, quoteId, idempotencyKey: key() }, meta());
    expect(accepted).toMatchObject({ status: "accepted", amountCents: 24000 });
    expect(t.events("quote.sent").map((e) => e.data)).toEqual([
      {
        quoteId,
        userId,
        vendorId: v.vendorId,
        amountCents: 24000,
        validUntil: new Date(t.now() + DAY).toISOString(),
      },
    ]);
    expect(t.events("quote.accepted").map((e) => e.data)).toEqual([
      { quoteId, userId, vendorId: v.vendorId, amountCents: 24000 },
    ]);
    const all = JSON.stringify(t.memory.state.events);
    expect(all).not.toMatch(/sink|inbound|parts/);
  });

  it("a vendor not approved, paused or unknown cannot be asked", async () => {
    const t = setup();
    const ask = (vendorId: string) =>
      t.h.createQuoteRequest(
        { userId: uuidv7(), vendorId, description: "x", photoKeys: [], idempotencyKey: key() },
        meta(),
      );
    const paused = t.addVendor({ kind: "service", status: "paused" });
    const applied = t.addVendor({ kind: "service", status: "applied" });
    await expect(ask(paused.vendorId)).rejects.toMatchObject({ code: "VENDOR_CLOSED" });
    await expect(ask(applied.vendorId)).rejects.toMatchObject({ code: "VENDOR_NOT_APPROVED" });
    await expect(ask(uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state.quotes).toEqual([]);
  });

  it("a service that is not the vendor's is NOT_FOUND", async () => {
    const t = setup();
    const v = t.addVendor({ kind: "service" });
    await expect(
      t.h.createQuoteRequest(
        {
          userId: uuidv7(),
          vendorId: v.vendorId,
          serviceId: uuidv7(),
          description: "x",
          photoKeys: [],
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("never another user's quote: accepting it is NOT_FOUND and changes nothing", async () => {
    const t = setup();
    const { v, quoteId } = await requested(t);
    await submit(t, v, quoteId);
    await expect(
      t.h.acceptQuote({ userId: uuidv7(), quoteId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(must(t.memory.state.quotes[0]).status).toBe("quoted");
  });

  it("never another vendor's request: quoting it is NOT_FOUND", async () => {
    const t = setup();
    const { quoteId } = await requested(t);
    const other = t.addVendor({ kind: "service" });
    await expect(submit(t, other, quoteId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("staff cannot quote; a quote valid until the past is refused", async () => {
    const t = setup();
    const { v, quoteId } = await requested(t);
    await expect(
      submit(t, v, quoteId, { actor: t.actorOf(v, { role: "staff" }) }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      submit(t, v, quoteId, { validUntil: new Date(t.now() - 1).toISOString() }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("order of steps: accept before a quote, quote twice, accept twice are INVALID_TRANSITION", async () => {
    const t = setup();
    const { v, userId, quoteId } = await requested(t);
    await expect(
      t.h.acceptQuote({ userId, quoteId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await submit(t, v, quoteId);
    await expect(submit(t, v, quoteId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    const k = key();
    await t.h.acceptQuote({ userId, quoteId, idempotencyKey: k }, meta());
    // The same key answers the same; another key is a second accept.
    await expect(
      t.h.acceptQuote({ userId, quoteId, idempotencyKey: k }, meta()),
    ).resolves.toMatchObject({ status: "accepted" });
    await expect(
      t.h.acceptQuote({ userId, quoteId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(t.events("quote.accepted")).toHaveLength(1);
  });

  it("past its validity: accepting is QUOTE_EXPIRED, and the job expires it once", async () => {
    const t = setup();
    const { v, userId, quoteId } = await requested(t);
    await submit(t, v, quoteId, { validUntil: new Date(t.now() + HOUR).toISOString() });
    t.advance(2 * HOUR);
    await expect(
      t.h.acceptQuote({ userId, quoteId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
    await runMinute(t.deps, uuidv7());
    await runMinute(t.deps, uuidv7());
    expect(must(t.memory.state.quotes[0]).status).toBe("expired");
    expect(t.events("quote.expired").map((e) => e.data)).toEqual([
      { quoteId, userId, vendorId: v.vendorId, amountCents: 24000 },
    ]);
    await expect(submit(t, v, quoteId)).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
  });
});

describe("a quote that can never be saved (D-252)", () => {
  type T = ReturnType<typeof setup>;
  /** `saveQuote` fails for these quotes, whatever is tried; how often it was. */
  function unsavable(t: T, bad: Set<string>): { tries: number } {
    const seen = { tries: 0 };
    const tx = t.deps.store.tx.bind(t.deps.store);
    t.deps.store.tx = (actor, work, access) =>
      tx(
        actor,
        (q) =>
          work({
            ...q,
            saveQuote: (row) => {
              if (!bad.has(row.id)) return q.saveQuote(row);
              seen.tries += 1;
              return Promise.reject(new Error("refused: Water under the kitchen sink"));
            },
          }),
        access,
      );
    return seen;
  }
  const minutes = async (t: T, n: number) => {
    for (let i = 0; i < n; i += 1) {
      await runMinute(t.deps, uuidv7());
      t.advance(MINUTE);
    }
  };
  const statusOf = (t: T, id: string) =>
    must(t.memory.state.quotes.find((q) => q.id === id)).status;
  const failures = (t: T) =>
    t.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["message"] === "quote_not_expired");
  /** Quoted, one after the other, and all past their validity. */
  async function due(t: T, n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const { v, quoteId } = await requested(t);
      await submit(t, v, quoteId, { validUntil: new Date(t.now() + HOUR + i).toISOString() });
      ids.push(quoteId);
    }
    t.advance(2 * HOUR);
    return ids;
  }

  it("never holds up the others, is named at error level by its id, and is tried once an hour", async () => {
    const t = setup();
    const ids = await due(t, 3);
    const bad = must(ids[0]);
    const fails = new Set([bad]);
    const seen = unsavable(t, fails);
    await minutes(t, 1);
    expect(ids.map((id) => statusOf(t, id))).toEqual(["quoted", "expired", "expired"]);
    expect(t.events("quote.expired").map((e) => (e.data as { quoteId: string }).quoteId)).toEqual(
      ids.slice(1),
    );
    expect(failures(t).map((l) => [l["level"], l["quoteId"]])).toEqual([["error", bad]]);
    expect(t.lines.join("\n")).not.toMatch(/sink|Includes parts/);
    // The rest of the hour: no other try, whatever the number of runs. Then one an hour.
    await minutes(t, 59);
    expect(seen.tries).toBe(1);
    await minutes(t, 4 * 60);
    expect(seen.tries).toBe(5);
    expect(failures(t)).toHaveLength(5);
  });

  it("a fault of a few minutes costs an hour at most, not the rest of the day", async () => {
    const t = setup();
    const [id = ""] = await due(t, 1);
    const fails = new Set([id]);
    unsavable(t, fails);
    await minutes(t, 5);
    fails.clear();
    // The fault began on the hour: 55 minutes more, then the next hour's first run.
    await minutes(t, 55);
    expect(statusOf(t, id)).toBe("quoted");
    await minutes(t, 1);
    expect(statusOf(t, id)).toBe("expired");
    expect(t.events("quote.expired")).toHaveLength(1);
  });

  it("a run asks about a whole list at once, and never twice about one quote", async () => {
    const t = setup();
    const ids = await due(t, 122);
    unsavable(t, new Set(ids.slice(0, 120)));
    // Two runs try them all: 100, then the other 20 with the two that can be saved.
    await minutes(t, 2);
    const asked: string[][] = [];
    const tx = t.deps.store.tx.bind(t.deps.store);
    t.deps.store.tx = (actor, work, access) =>
      tx(
        actor,
        (q) =>
          work({
            ...q,
            keyed: (method, one) => {
              asked.push([one]);
              return q.keyed(method, one);
            },
            keyedAmong: (method, keys) => {
              asked.push([...keys]);
              return q.keyedAmong(method, keys);
            },
          }),
        access,
      );
    await minutes(t, 1);
    expect(asked.map((keys) => keys.length)).toEqual([100, 20]);
    expect(new Set(asked.flat()).size).toBe(120);
  });

  it("its tries are kept under a name no method of the contract has", async () => {
    const t = setup();
    unsavable(t, new Set(await due(t, 1)));
    const before = new Set(t.memory.state.keyed.keys());
    await minutes(t, 1);
    const kept = [...t.memory.state.keyed.keys()].filter((k) => !before.has(k));
    expect(kept.map((k) => k.split(":")[0])).toEqual(["jobExpireQuote"]);
    for (const job of TRY_JOBS) expect(Object.keys(catalogueQuotesMethods)).not.toContain(job);
  });

  it("a hundred and more of them do not stand in front of the others", async () => {
    const t = setup();
    const ids = await due(t, 122);
    unsavable(t, new Set(ids.slice(0, 120)));
    await minutes(t, 5);
    expect(ids.slice(120).map((id) => statusOf(t, id))).toEqual(["expired", "expired"]);
  });

  it("an embedding call that never answers does not hold quotes up", async () => {
    let called: () => void = () => undefined;
    const hanging = new Promise<void>((resolve) => {
      called = resolve;
    });
    const t = setup({
      embedder: {
        model: "m",
        embed: () => {
          called();
          return new Promise(() => undefined);
        },
      },
    });
    const [id] = await due(t, 1);
    await listProduct(t, t.addVendor());
    let sent: string[] = [];
    const publish = () => {
      sent = t.events("quote.expired").map((e) => (e.data as { quoteId: string }).quoteId);
      return Promise.resolve();
    };
    await Promise.race([runMinute(t.deps, uuidv7(), publish), hanging]);
    expect(statusOf(t, must(id))).toBe("expired");
    // Nor its event: the outbox is published before the call.
    expect(sent).toEqual([id]);
  });

  it("the expiries, the outbox and the embeddings: none stops when another fails", async () => {
    const calls: string[] = [];
    const t = setup({
      embedder: {
        model: "m",
        embed: () => {
          calls.push("embed");
          return Promise.resolve([1]);
        },
      },
    });
    await listProduct(t, t.addVendor());
    const tx = t.deps.store.tx.bind(t.deps.store);
    const down = () => Promise.reject(new Error("refused"));
    t.deps.store.tx = (actor, work, access) =>
      tx(actor, (q) => work({ ...q, expiredQuotes: down, expiredImports: down }), access);
    await runMinute(t.deps, uuidv7(), () => {
      calls.push("publish");
      return down();
    });
    expect(calls).toEqual(["publish", "embed"]);
    const failed = t.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["message"] === "job_failed");
    expect(failed.map((l) => l["job"])).toEqual(["quote_expiry", "import_expiry", "outbox"]);
  });

  it("the daily clean-up goes on when the old quotes cannot be erased", async () => {
    const t = setup();
    await requested(t);
    t.memory.seed((s) => s.seen.set(uuidv7(), t.now()));
    t.advance(31 * DAY);
    const tx = t.deps.store.tx.bind(t.deps.store);
    t.deps.store.tx = (actor, work, access) =>
      tx(
        actor,
        (q) => work({ ...q, eraseOldQuotes: () => Promise.reject(new Error("refused")) }),
        access,
      );
    await runDaily(t.deps, uuidv7());
    expect(t.memory.state.keyed.size).toBe(0);
    expect(t.memory.state.seen.size).toBe(0);
    expect(t.lines.filter((l) => l.includes("job_failed"))).toHaveLength(1);
  });

  it("the daily clean-up says it is done only of the steps that ran", async () => {
    const t = setup();
    const down = () => Promise.reject(new Error("refused"));
    const failing: Partial<Tx> = { eraseOldQuotes: down };
    const tx = t.deps.store.tx.bind(t.deps.store);
    t.deps.store.tx = (actor, work, access) => tx(actor, (q) => work({ ...q, ...failing }), access);
    const done = () =>
      t.lines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l["message"] === "retention_done");
    await runDaily(t.deps, uuidv7());
    expect(done()).toMatchObject([{ keyed: 0, events: 0 }]);
    expect(done()[0]).not.toHaveProperty("quotes");
    Object.assign(failing, { pruneKeyed: down, pruneEvents: down });
    await runDaily(t.deps, uuidv7());
    expect(done()).toHaveLength(1);
  });
});

describe("who may still act on a quote", () => {
  it("a vendor no longer approved: accepting its quote is FORBIDDEN, nothing emitted", async () => {
    const t = setup();
    const { v, userId, quoteId } = await requested(t);
    await submit(t, v, quoteId);
    await t.deliver(vendorServiceEvents["vendor.status_changed"], {
      vendorId: v.vendorId,
      kind: "service",
      status: "closed",
      previous: "approved",
    });
    await expect(
      t.h.acceptQuote({ userId, quoteId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(t.events("quote.accepted")).toEqual([]);
  });

  it("an erased request (user.closed) can be neither quoted nor accepted: NOT_FOUND", async () => {
    const t = setup();
    const { v, userId, quoteId } = await requested(t);
    await t.deliver(userServiceEvents["user.closed"], {
      userId,
      mode: "delete",
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
    });
    await expect(submit(t, v, quoteId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.events("quote.sent")).toEqual([]);
  });

  it("photo keys must be messaging-gateway's inbound/<id>/<n>", async () => {
    const t = setup();
    const v = t.addVendor({ kind: "service" });
    for (const bad of ["vendor/x/1.jpg", "inbound/../secret/0", "inbound/abc/12", "inbound//0"]) {
      await expect(
        t.h.createQuoteRequest(
          {
            userId: uuidv7(),
            vendorId: v.vendorId,
            description: "Leak",
            photoKeys: [bad],
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(t.memory.state.quotes).toEqual([]);
  });
});

describe("erasure (§22): quote requests and their photos", () => {
  it("user.closed erases the user's descriptions and photo keys, keeps the quote, once", async () => {
    const t = setup();
    const mine = await requested(t);
    const other = await requested(t);
    await submit(t, mine.v, mine.quoteId);
    const closed = {
      userId: mine.userId,
      mode: "delete" as const,
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
    };
    const { envelope, outcome } = await t.deliver(userServiceEvents["user.closed"], closed);
    expect(outcome).toBe("processed");
    await expect(t.h.handleEvent(JSON.parse(JSON.stringify(envelope)))).resolves.toBe("duplicate");
    const [a, b] = [mine.quoteId, other.quoteId].map((id) =>
      must(t.memory.state.quotes.find((q) => q.id === id)),
    );
    // The words, the photos and the store's note go (the owner, 2026-12-23); the quote stays, ended.
    expect(a).toMatchObject({ status: "expired", amountCents: 24000, photoKeys: [] });
    expect(a?.validUntil).toEqual(new Date(t.now() + DAY));
    expect(a?.description).toBeUndefined();
    expect(a?.vendorNote).toBeUndefined();
    expect(a?.erasedAt).toBeDefined();
    expect(b?.description).toContain("sink");
    expect(b?.photoKeys).toEqual(["inbound/abc/1"]);
    // The keyed answers of the user go too (their request hash is a hash of the words).
    expect([...t.memory.state.keyed.values()].some((k) => k.userId === mine.userId)).toBe(false);
  });

  const closing = (t: ReturnType<typeof setup>, userId: string) => ({
    userId,
    mode: "delete" as const,
    closedAt: new Date(t.now()).toISOString(),
    erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
  });
  const closedEvent = (t: ReturnType<typeof setup>, userId: string): unknown =>
    JSON.parse(
      JSON.stringify(
        buildEnvelope(
          userServiceEvents["user.closed"],
          {
            data: closing(t, userId),
            actor: { kind: "system" },
            correlationId: uuidv7(),
            idempotencyKey: key(),
          },
          t.now,
        ),
      ),
    );
  const ANSWER = "privacy.erasure_completed";

  it("user.closed is answered once, for that user alone, with nothing of what was erased (D-212)", async () => {
    const t = setup();
    const { userId } = await requested(t);
    const { envelope } = await t.deliver(userServiceEvents["user.closed"], closing(t, userId));
    const again = await t.h.handleEvent(JSON.parse(JSON.stringify(envelope)));
    expect(again).toBe("duplicate");
    const answers = t.events(ANSWER);
    expect(answers.map((e) => e.data)).toEqual([{ userId, service: "catalogue-quotes-service" }]);
    expect(answers[0]).toMatchObject({
      actor: { kind: "system" },
      correlationId: envelope.correlationId,
      idempotencyKey: `erasure:catalogue-quotes-service:${userId}`,
    });
    expect(JSON.stringify(answers)).not.toMatch(/sink|0142|inbound/);
    expect(t.lines.join("\n")).not.toContain(userId);
  });

  it("a closed account that never asked for a quote is answered too, or its erasure never ends", async () => {
    const t = setup();
    const userId = uuidv7();
    await t.deliver(userServiceEvents["user.closed"], closing(t, userId));
    expect(t.events(ANSWER).map((e) => e.data)).toEqual([
      { userId, service: "catalogue-quotes-service" },
    ]);
  });

  it("a second user.closed for the same user is answered under the same key", async () => {
    const t = setup();
    const { userId } = await requested(t);
    await t.deliver(userServiceEvents["user.closed"], closing(t, userId));
    await t.deliver(userServiceEvents["user.closed"], closing(t, userId));
    const keys = t.events(ANSWER).map((e) => e.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  it("a closed account asks for nothing more: a new request and an old key both NOT_FOUND, nothing written", async () => {
    const t = setup();
    const v = t.addVendor({ kind: "service" });
    const userId = uuidv7();
    const ask = (user: string, idempotencyKey: string) =>
      t.h.createQuoteRequest(
        {
          userId: user,
          vendorId: v.vendorId,
          description: "Water under the kitchen sink",
          photoKeys: ["inbound/abc/1"],
          idempotencyKey,
        },
        meta(),
      );
    const used = key();
    await ask(userId, used);
    await t.deliver(userServiceEvents["user.closed"], closing(t, userId));
    const before = structuredClone(t.memory.state);
    await expect(ask(userId, used)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ask(userId, key())).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state).toEqual(before);
    await expect(ask(uuidv7(), key())).resolves.toMatchObject({ status: "requested" });
  });

  it("one lock order: a request takes its key's lock then its account's, a closing only the account's", async () => {
    const t = setup();
    const locks: string[] = [];
    const deps: typeof t.deps = {
      ...t.deps,
      store: {
        tx: (actor, work, access) =>
          t.memory.store.tx(
            actor,
            (tx) =>
              work({
                ...tx,
                lockKey: (method, k) => {
                  locks.push(`${method}:${k}`);
                  return tx.lockKey(method, k);
                },
              }),
            access,
          ),
      },
    };
    const userId = uuidv7();
    const idempotencyKey = key();
    await createQuoteRequest(
      deps,
      {
        userId,
        vendorId: t.addVendor({ kind: "service" }).vendorId,
        description: "Leak",
        photoKeys: [],
        idempotencyKey,
      },
      uuidv7(),
    );
    expect(locks.splice(0)).toEqual([`createQuoteRequest:${idempotencyKey}`, `closing:${userId}`]);
    await handleEvent(deps, closedEvent(t, userId));
    expect(locks).toEqual([`closing:${userId}`]);
  });

  it("what a closed account leaves open ends quietly: no quote.expired, then or later", async () => {
    const t = setup();
    const userId = uuidv7();
    const [asked, quoted, accepted] = [
      await requested(t, userId),
      await requested(t, userId),
      await requested(t, userId),
    ];
    await submit(t, quoted.v, quoted.quoteId);
    await submit(t, accepted.v, accepted.quoteId);
    await t.h.acceptQuote({ userId, quoteId: accepted.quoteId, idempotencyKey: key() }, meta());
    const decidedAt = new Date(t.now());
    t.advance(HOUR);
    const written = t.memory.state.events.length;
    await t.deliver(userServiceEvents["user.closed"], closing(t, userId));
    const q = (id: string) => must(t.memory.state.quotes.find((x) => x.id === id));
    expect(q(asked.quoteId)).toMatchObject({ status: "expired", decidedAt: new Date(t.now()) });
    expect(q(quoted.quoteId)).toMatchObject({ status: "expired", decidedAt: new Date(t.now()) });
    expect(q(accepted.quoteId)).toMatchObject({ status: "accepted", decidedAt });
    t.advance(2 * DAY);
    await runMinute(t.deps, uuidv7());
    expect(t.memory.state.events.slice(written).map((e) => e.type)).toEqual([ANSWER]);
  });

  it("the answer and the erasure are one transaction: no answer written, nothing erased, taken again later", async () => {
    const t = setup();
    const { userId, quoteId } = await requested(t);
    let down = true;
    const deps: typeof t.deps = {
      ...t.deps,
      store: {
        tx: (actor, work, access) =>
          t.memory.store.tx(
            actor,
            (tx) =>
              work({
                ...tx,
                writeEvent: (e) => (down ? Promise.reject(new Error("down")) : tx.writeEvent(e)),
              }),
            access,
          ),
      },
    };
    const event = closedEvent(t, userId);
    const quote = () => must(t.memory.state.quotes.find((q) => q.id === quoteId));
    await expect(handleEvent(deps, event)).rejects.toThrow("down");
    expect(quote().description).toContain("sink");
    expect(t.events(ANSWER)).toEqual([]);
    down = false;
    await expect(handleEvent(deps, event)).resolves.toBe("processed");
    expect(quote().description).toBeUndefined();
    expect(t.events(ANSWER)).toHaveLength(1);
  });

  it("the daily job erases requests older than 12 months, the store's note too, and leaves newer ones", async () => {
    const t = setup();
    const old = await requested(t);
    await submit(t, old.v, old.quoteId, {
      validUntil: new Date(t.now() + 400 * DAY).toISOString(),
    });
    t.advance(200 * DAY);
    const recent = await requested(t);
    t.advance(170 * DAY);
    await runDaily(t.deps, uuidv7());
    const q = (id: string) => must(t.memory.state.quotes.find((x) => x.id === id));
    expect(q(old.quoteId).erasedAt).toBeDefined();
    expect(q(old.quoteId).photoKeys).toEqual([]);
    expect(q(old.quoteId).vendorNote).toBeUndefined();
    // Nobody can act on it any more, so it ends, without an event as the closed account's do.
    expect(q(old.quoteId).status).toBe("expired");
    expect(t.events("quote.expired")).toEqual([]);
    expect(q(recent.quoteId)).toMatchObject({ status: "requested" });
    expect(q(recent.quoteId).description).toBeDefined();
  });
});

describe("vendor status from vendor-service's events", () => {
  it("forward only: a late older event does not undo a newer status", async () => {
    const t = setup();
    const vendorId = uuidv7();
    await t.deliver(
      vendorServiceEvents["vendor.approved"],
      { vendorId, kind: "service", status: "approved" },
      t.now(),
    );
    await t.deliver(
      vendorServiceEvents["vendor.status_changed"],
      { vendorId, kind: "service", status: "paused", previous: "approved" },
      t.now() + 2000,
    );
    await t.deliver(
      vendorServiceEvents["vendor.approved"],
      { vendorId, kind: "service", status: "approved" },
      t.now() + 1000,
    );
    expect(t.memory.state.vendors.get(vendorId)?.status).toBe("paused");
  });

  it("a pause of one location does not change the vendor's status", async () => {
    const t = setup();
    const vendorId = uuidv7();
    await t.deliver(
      vendorServiceEvents["vendor.approved"],
      { vendorId, kind: "product", status: "approved" },
      t.now(),
    );
    await t.deliver(
      vendorServiceEvents["vendor.paused"],
      { vendorId, kind: "product", status: "paused", locationId: uuidv7() },
      t.now() + 1000,
    );
    expect(t.memory.state.vendors.get(vendorId)?.status).toBe("approved");
    await t.deliver(
      vendorServiceEvents["vendor.paused"],
      { vendorId, kind: "product", status: "paused" },
      t.now() + 2000,
    );
    expect(t.memory.state.vendors.get(vendorId)?.status).toBe("paused");
  });

  it("two statuses at the same instant: the one that is not approved wins, in either order", async () => {
    for (const order of [
      ["approved", "paused"],
      ["paused", "approved"],
    ] as const) {
      const t = setup();
      const vendorId = uuidv7();
      for (const status of order) {
        await t.deliver(
          vendorServiceEvents["vendor.status_changed"],
          { vendorId, kind: "product", status, previous: "under_review" },
          t.now(),
        );
      }
      expect(t.memory.state.vendors.get(vendorId)?.status).toBe("paused");
    }
  });

  it("vendor.document_expiring and vendor.document_expired are acknowledged and change nothing", async () => {
    const t = setup();
    const document = {
      vendorId: uuidv7(),
      documentId: uuidv7(),
      docKind: "licence_electrical" as const,
      expiresAt: "2026-12-31",
    };
    const updated = await t.deliver(vendorServiceEvents["vendor.updated"], {
      vendorId: document.vendorId,
      kind: "service",
      status: "approved",
      changedFields: ["profile"],
    });
    const expiring = await t.deliver(vendorServiceEvents["vendor.document_expiring"], {
      ...document,
      daysLeft: 7,
    });
    const expired = await t.deliver(vendorServiceEvents["vendor.document_expired"], {
      ...document,
      pausedCategories: ["electrical"],
    });
    expect([updated.outcome, expiring.outcome, expired.outcome]).toEqual([
      "processed",
      "processed",
      "processed",
    ]);
    expect(t.memory.state.vendors.size).toBe(0);
  });

  it("an event that breaks its contract is VALIDATION_FAILED (dead-lettered), changing nothing", async () => {
    const t = setup();
    await expect(t.h.handleEvent({ type: "vendor.approved", data: {} })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(t.memory.state.vendors.size).toBe(0);
  });
});
