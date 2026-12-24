import { describe, expect, it } from "vitest";

import { toBase64 } from "../src/lib/documents";
import { AT, type Service, service } from "./fake-catalogue";

/**
 * The stand-in keeps the service's own rules (services/catalogue-quotes-service/src/bulk.ts), so
 * what the import's tests prove on it holds there too: these are the ones it is easy to get wrong.
 */
const HEAD = "productId,name,category,priceCents,taxCategory,inStock";
const send = (s: Service, csv: string, idempotencyKey = "key-00000001") =>
  s.door.post("/api/catalogue-quotes-service/bulkUpload", {
    ...{ locationId: AT, format: "csv", idempotencyKey },
    contentBase64: toBase64(new TextEncoder().encode(csv)),
  });
const applied = (answer: Awaited<ReturnType<typeof send>>): unknown =>
  answer.ok ? (answer.body as { applied: unknown }).applied : answer.code;

describe("the stand-in for the service", () => {
  it("checks the rows before it looks at the key, and keeps no key for a file it refused", async () => {
    const s = service();
    const good = `${HEAD}\n,Rice,groceries,500,grocery,true`;
    const bad = `${HEAD}\n,,groceries,500,grocery,true`;
    expect(applied(await send(s, bad))).toBe(false);
    expect(applied(await send(s, good))).toBe(true);
    // The key is known by now, and a broken file is still told what is wrong with its rows.
    expect(await send(s, bad)).toMatchObject({
      ok: true,
      body: { applied: false, errors: [{ row: 2, field: "name" }] },
    });
    expect(applied(await send(s, good.replace("Rice", "Yam")))).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(applied(await send(s, good))).toBe(true);
    expect(s.rows).toHaveLength(1);
  });

  it("wants every row whole: its five columns, filled, and as many cells as there are names", async () => {
    const s = service();
    const errors = async (csv: string): Promise<unknown> => {
      const answer = await send(s, csv);
      return answer.ok ? (answer.body as { errors: unknown }).errors : answer.code;
    };
    expect(await errors("name,priceCents\nRice,500")).toHaveLength(3);
    expect(await errors(`${HEAD},price\n,Rice,groceries,500,grocery,true,5`)).toMatchObject([
      { row: 1, field: "price" },
    ]);
    expect(await errors(`${HEAD}\n,Rice,groceries,500,grocery`)).toMatchObject([{ row: 2 }]);
    expect(await errors(`${HEAD}\n,Rice,groceries,5.00,,yes`)).toMatchObject([
      { row: 2, field: "priceCents" },
      { row: 2, field: "taxCategory" },
      { row: 2, field: "inStock" },
    ]);
    expect(s.rows).toHaveLength(0);
  });

  it("clears what an empty cell names on an update, and keeps what the file does not name", async () => {
    const s = service([{ name: "Rice", brand: "House", description: "Ours", active: false }]);
    const [row] = s.rows;
    const id = row?.id ?? "";
    await send(s, `${HEAD},brand\n${id},Rice,groceries,600,grocery,true,`);
    expect(s.rows[0]).toMatchObject({ priceCents: 600, description: "Ours", active: false });
    expect(s.rows[0]?.brand).toBeUndefined();
    await send(s, `${HEAD},active\n${id},Rice,groceries,600,grocery,true,true`, "key-00000002");
    expect(s.rows[0]?.active).toBe(true);
  });

  it("does not put a price under a sale price, and names the row", async () => {
    const s = service([{ name: "Rice", salePriceCents: 450 }]);
    const csv = `${HEAD}\n,Yam,groceries,500,grocery,true\n${s.rows[0]?.id ?? ""},Rice,groceries,400,grocery,true`;
    expect(await send(s, csv)).toMatchObject({ body: { applied: false, errors: [{ row: 3 }] } });
    expect(s.rows).toHaveLength(1);
  });

  it("lists the newest change first, with nothing the service does not say", async () => {
    const s = service([{ name: "One", brand: "House" }, { name: "Two" }]);
    s.touch(s.rows[0]);
    const answer = await s.door.post("/api/catalogue-quotes-service/listVendorProducts", {
      page: { limit: 50 },
    });
    const items = answer.ok ? (answer.body as { items: object[] }).items : [];
    expect(items).toMatchObject([{ name: "One" }, { name: "Two" }]);
    expect(items[0]).not.toHaveProperty("brand");
    expect(items[0]).toHaveProperty("updatedAt");
  });
});
