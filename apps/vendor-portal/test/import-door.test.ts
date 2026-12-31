import { describe, expect, it } from "vitest";

import { ask, listOf } from "../src/lib/import-door";
import { AT, type Held, LOST, idOf, no, service } from "./fake-catalogue";

/** The way to the service: what is asked again, what is waited for, and the store's own list. */

const many = (n: number): Partial<Held>[] =>
  Array.from({ length: n }, (_, i) => ({ name: `Item ${String(i)}` }));
const start = { locationId: AT, source: "csv", idempotencyKey: "one-key-1" };
const idIn = (answer: unknown) => (answer as { importId?: string } | null)?.importId;

describe("a call", () => {
  it("is asked again as it was when its answer is lost, so it lands once", async () => {
    const s = await service();
    s.odd = (_, n) => (n === 1 ? "lost" : undefined);
    const came = await ask(s.door, "startImport", start, idIn);
    expect(came.kind).toBe("read");
    expect(s.calls.map(({ body }) => body)).toEqual([start, start]);
    const { items } = (await s.answer("listImports", {})) as { items: unknown[] };
    expect(items).toHaveLength(1);
  });

  it("waits its turn when it is too much at once, longer than the minute that is counted", async () => {
    const s = await service();
    s.odd = (_, n) => (n <= 4 ? no(429, "RATE_LIMITED") : undefined);
    expect((await ask(s.door, "startImport", start, idIn)).kind).toBe("read");
    expect(s.waits.reduce((a, b) => a + b)).toBeGreaterThan(60_000);
  });

  it("stops in the end, and says whether it may have landed", async () => {
    const s = await service();
    s.odd = () => LOST;
    expect(await ask(s.door, "startImport", start, idIn)).toEqual({
      ...{ kind: "stopped", code: "UNAVAILABLE", isUnsure: true },
    });
    expect(s.calls).toHaveLength(3);
    s.odd = () => no(403, "FORBIDDEN");
    expect(await ask(s.door, "startImport", start, idIn)).toEqual({
      ...{ kind: "stopped", code: "FORBIDDEN", isUnsure: false },
    });
    s.odd = () => no(429, "RATE_LIMITED");
    expect(await ask(s.door, "startImport", start, idIn)).toMatchObject({ code: "RATE_LIMITED" });
    s.odd = () => no(401, "UNAUTHENTICATED");
    expect(await ask(s.door, "startImport", start, idIn)).toEqual({ kind: "ended" });
  });

  it("does not take an answer it cannot read for a good one", async () => {
    const s = await service();
    expect(await ask(s.door, "startImport", start, () => undefined)).toMatchObject({
      ...{ kind: "stopped", code: "UNAVAILABLE", isUnsure: true },
    });
  });
});

describe("the store's list", () => {
  const read = async (list: ReturnType<typeof listOf>): Promise<string[]> => {
    const came = await list();
    return came.kind === "read" ? came.value.map(({ name }) => name) : [];
  };

  it("is read whole, for the one location", async () => {
    const elsewhere = { name: "Elsewhere", locationId: idOf(999) };
    const s = await service([...many(120), elsewhere], { locations: [AT, idOf(999)] });
    expect(await read(listOf(s.door, AT))).toHaveLength(120);
  });

  it("does not miss one that moved to the top while it was being read", async () => {
    const s = await service(many(120));
    s.odd = (_, n) => {
      if (n === 2) s.touch("Item 5", {});
      return undefined;
    };
    expect(new Set(await read(listOf(s.door, AT))).size).toBe(120);
  });

  it("knows on asking again what is new and what changed, and asks little", async () => {
    const s = await service(many(200));
    const list = listOf(s.door, AT);
    await read(list);
    for (let i = 0; i < 70; i += 1) s.add({ name: `New ${String(i)}` });
    s.touch("Item 3", { name: "Changed" });
    const now = await read(list);
    expect(now).toHaveLength(270);
    expect(now).toContain("Changed");
    expect(now).not.toContain("Item 3");
    const calls = s.calls.length;
    await read(list);
    expect(s.calls.length - calls).toBe(1);
  });
});
