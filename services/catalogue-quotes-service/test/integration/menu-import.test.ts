import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import type { Deps } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import type { Integration } from "./global-setup";

/**
 * The menu import (D-221), for real: this Worker's own entrypoint on a real Postgres with every
 * migration, as `svc_catalogue_app` under RLS, and vendor-service's real Worker for an owner's
 * location. What must hold whatever happens at the same moment: each item is listed once and only
 * once, by the same call sent again, by two devices, by two imports of one file, and by a call that
 * dies between two items. `inspect` is a superuser, for the tests alone: rows no method shows. The
 * words for age-restricted goods run in this Worker's own handlers on that database, with a short
 * list made up here: the one it ships is empty.
 */

const setup: Integration = inject("integration");
const bindings = env as unknown as Env & { INSPECT_DB: Hyperdrive };

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const portal = (exports as unknown as Record<string, Stub>)["VendorPortalApi"];
async function call<T>(method: string, input: object): Promise<T> {
  const fn = portal?.[method];
  if (fn === undefined) throw new Error(`no ${method}`);
  return (await fn(input, { correlationId: uuidv7() })) as T;
}

async function superuser(): Promise<Client> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  return client;
}
async function inspect<Row = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const client = await superuser();
  try {
    return (await client.query(text, values)).rows as Row[];
  } finally {
    await client.end();
  }
}

/**
 * Runs `during` while a transaction of the test's own holds what `text` locks, then lets go: what
 * it changed is undone, or (`end`: commit) there from then on.
 */
async function holding(
  text: string,
  values: unknown[],
  during: () => Promise<void>,
  end: "rollback" | "commit" = "rollback",
) {
  const client = await superuser();
  try {
    await client.query("begin");
    await client.query(text, values);
    await during();
    await client.query(end);
  } finally {
    // Closing it undoes what did not get that far.
    await client.end();
  }
}
/** This service's connections that wait for a lock, once there are `n` of them. */
const stopped = (n: number): Promise<number[]> =>
  vi.waitFor(
    async () => {
      const rows = await inspect<{ pid: number }>(
        `select pid from pg_stat_activity
          where usename = 'svc_catalogue_app' and wait_event_type = 'Lock'`,
      );
      expect(rows).toHaveLength(n);
      return rows.map((row) => row.pid);
    },
    { timeout: 4_000, interval: 50 },
  );

interface Item {
  itemId: string;
  name?: string;
  flags: string[];
  state: string;
  matchedProductId?: string;
  publishedId?: string;
}
interface Published {
  status: string;
  results: { itemId: string; result: string; publishedId?: string; reason?: string }[];
}

/** A store of its own, so no test sees another's list. A manager's location needs no lookup. */
function shop() {
  const [vendorId, locationId] = [uuidv7(), uuidv7()];
  const actor = {
    kind: "vendor",
    id: uuidv7(),
    vendorId,
    role: "manager",
    locationIds: [locationId],
    vendorStatus: "approved",
    via: "portal",
  };
  const key = () => `it-${uuidv7()}`;
  const s = {
    vendorId,
    locationId,
    actor,
    key,
    start: async (more: object = {}) =>
      (
        await call<{ importId: string }>("startImport", {
          actor,
          locationId,
          source: "csv",
          defaults: { kind: "product", category: "groceries", taxCategory: "basic_grocery" },
          idempotencyKey: key(),
          ...more,
        })
      ).importId,
    add: (importId: string, rows: object[], idempotencyKey = key()) =>
      call<{ accepted: number }>("addImportRows", { actor, importId, rows, idempotencyKey }),
    items: async (importId: string) => {
      const items: Item[] = [];
      let cursor: string | undefined;
      do {
        const got = await call<{ items: Item[]; nextCursor?: string }>("getImport", {
          actor,
          importId,
          page: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
        });
        items.push(...got.items);
        cursor = got.nextCursor;
      } while (cursor !== undefined);
      return items;
    },
    publish: (importId: string, itemIds: string[], idempotencyKey = key()) =>
      call<Published>("publishImport", { actor, importId, itemIds, idempotencyKey }),
    /** New prices for products by their id, in this order, as the older upload sends them. */
    upload: (rows: { id: string; name: string }[], priceCents: number) =>
      call<{ applied: boolean; updated: number }>("bulkUpload", {
        ...{ actor, locationId, format: "csv", idempotencyKey: key() },
        contentBase64: btoa(
          [
            "productId,name,category,priceCents,taxCategory,inStock",
            ...rows.map((r) => `${r.id},${r.name},groceries,${priceCents},basic_grocery,true`),
          ].join("\n"),
        ),
      }),
    /** An import of these names, checked and ready; its items' ids in order. */
    ready: async (names: string[], price = "4.50") => {
      const importId = await s.start();
      await s.add(
        importId,
        names.map((name) => ({ name, printedPrice: price })),
      );
      return { importId, ids: (await s.items(importId)).map((item) => item.itemId) };
    },
    listed: () =>
      inspect<{ id: string; name: string; price_cents: number }>(
        "select id, name, price_cents from catalogue.products where vendor_id = $1 order by name",
        [vendorId],
      ),
  };
  return s;
}
const names = (n: number, word = "Item") =>
  Array.from({ length: n }, (_, i) => `${word} ${String(i + 1).padStart(3, "0")}`);
const settled = async <T>(all: Promise<T>[]) => {
  const outcomes = await Promise.allSettled(all);
  return {
    done: outcomes.flatMap((o) => (o.status === "fulfilled" ? [o.value] : [])),
    codes: outcomes.flatMap((o) =>
      o.status === "rejected" ? [(o.reason as { code?: string }).code] : [],
    ),
  };
};

describe.skipIf(setup.skip !== undefined)(
  `the menu import, real database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;

    it("a file becomes drafts, then listings: an owner's location is asked of vendor-service, and nothing is live before publishing", async () => {
      const actor = {
        kind: "vendor",
        id: uuidv7(),
        vendorId: ids.farVendorId,
        role: "owner",
        locationIds: [],
        vendorStatus: "approved",
        via: "portal",
      };
      const start = (locationId: string) =>
        call<{ importId: string; status: string }>("startImport", {
          actor,
          locationId,
          source: "csv",
          defaults: { kind: "product", category: "groceries", taxCategory: "basic_grocery" },
          idempotencyKey: `it-${uuidv7()}`,
        });
      await expect(start(ids.storeLocationId)).rejects.toMatchObject({ code: "NOT_FOUND" });
      const { importId } = await start(ids.farLocationId);
      const about = { actor, importId };
      await call("addImportRows", {
        ...about,
        rows: [
          { name: "Pâté végé", printedPrice: "12,99 $", brand: "L’Érable", sizeLabel: "250 g" },
          { name: "Scotch bonnet", printedPrice: "market price" },
        ],
        idempotencyKey: `it-${uuidv7()}`,
      });
      const listed = () =>
        inspect(
          `select id, name, brand, size_label, price_cents, category, tax_category, in_stock, active
           from catalogue.products where vendor_id = $1`,
          [ids.farVendorId],
        );
      expect(await listed()).toEqual([]);
      const got = await call<{ items: Item[]; counts: object }>("getImport", {
        ...about,
        page: {},
      });
      expect(got.counts).toEqual({ needsFix: 1, ready: 1, published: 0, dropped: 0 });
      const [pate, pepper] = got.items.map((item) => item.itemId);
      const fixed = await call<Item>("saveImportItem", {
        ...about,
        itemId: pepper,
        fields: { kind: "product", name: "Scotch bonnet", priceCents: 350 },
        idempotencyKey: `it-${uuidv7()}`,
      });
      expect(fixed).toMatchObject({ state: "ready", flags: [] });
      const { results, status } = await call<Published>("publishImport", {
        ...about,
        itemIds: [pate, pepper],
        idempotencyKey: `it-${uuidv7()}`,
      });
      expect(status).toBe("published");
      expect(results.map((r) => r.result)).toEqual(["created", "created"]);
      const live = { category: "groceries", tax_category: "basic_grocery" };
      const on = { in_stock: true, active: true };
      expect(await listed()).toEqual(
        expect.arrayContaining([
          {
            ...{ id: pate, name: "Pâté végé", brand: "L’Érable", size_label: "250 g" },
            ...{ price_cents: 1299, ...live, ...on },
          },
          {
            ...{ id: pepper, name: "Scotch bonnet", brand: null, size_label: null },
            ...{ price_cents: 350, ...live, ...on },
          },
        ]),
      );
    });

    it("the same call five times at the same moment: every one gets the same answer, and each item is listed once", async () => {
      const s = shop();
      const { importId, ids: items } = await s.ready(names(10));
      const key = s.key();
      const answers = await Promise.all(
        Array.from({ length: 5 }, () => s.publish(importId, items, key)),
      );
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(answers[0]?.results.map((r) => r.result)).toEqual(items.map(() => "created"));
      expect((await s.listed()).map((p) => p.name)).toEqual(names(10));
    });

    it("five devices at the same moment, each its own call and its own order: each item is created by one of them and listed once", async () => {
      const s = shop();
      const { importId, ids: items } = await s.ready(names(20));
      const { done, codes } = await settled(
        [0, 1, 2, 3, 4].map((turn) =>
          s.publish(importId, [...items.slice(turn * 4), ...items.slice(0, turn * 4)]),
        ),
      );
      expect(codes).toEqual([]);
      const results = done.flatMap((answer) => answer.results);
      for (const id of items) {
        const about = results.filter((r) => r.itemId === id);
        expect(about.map((r) => r.result).sort()).toEqual(
          ["created", ...Array<string>(4).fill("unchanged")].sort(),
        );
        expect(new Set(about.map((r) => r.publishedId))).toEqual(new Set([id]));
      }
      expect((await s.listed()).map((p) => p.name)).toEqual(names(20));
    });

    it("two imports of one list published at the same moment: the second finds the first's listings and adds none", async () => {
      const s = shop();
      const [first, second] = [await s.ready(names(15)), await s.ready(names(15))];
      expect(second.importId).not.toBe(first.importId);
      const [a, b] = await Promise.all([
        s.publish(first.importId, first.ids),
        s.publish(second.importId, second.ids),
      ]);
      const outcome = (answer: Published) => new Set(answer.results.map((r) => r.result));
      expect([outcome(a), outcome(b)]).toEqual(
        expect.arrayContaining([new Set(["created"]), new Set(["unchanged"])]),
      );
      expect(b.results.map((r) => r.publishedId)).toEqual(a.results.map((r) => r.publishedId));
      expect(await s.listed()).toHaveLength(15);
    });

    it("two imports of one service list, at two locations, published at the same moment: the store has each service once", async () => {
      const s = shop();
      const there = uuidv7();
      const actor = { ...s.actor, locationIds: [s.locationId, there] };
      const drafted = async (locationId: string) => {
        const importId = await s.start({ actor, locationId, defaults: { kind: "service" } });
        await call("addImportRows", {
          ...{ actor, importId, idempotencyKey: s.key() },
          rows: names(3, "Repair").map((name) => ({ name, printedPrice: "80" })),
        });
        const { items } = await call<{ items: Item[] }>("getImport", { actor, importId, page: {} });
        for (const { itemId, name } of items) {
          await call("saveImportItem", {
            ...{ actor, importId, itemId, idempotencyKey: s.key() },
            fields: {
              ...{ kind: "service", name, category: "plumbing", priceCents: 8000 },
              ...{ pricingType: "fixed", calloutFeeCents: 0 },
            },
          });
        }
        return { importId, itemIds: items.map((item) => item.itemId) };
      };
      const [here, elsewhere] = [await drafted(s.locationId), await drafted(there)];
      const publish = (about: object) =>
        call<Published>("publishImport", { actor, ...about, idempotencyKey: s.key() });
      // Nothing can be written yet, so both have read what the store sells as far as they can.
      let both: Promise<Published[]> | undefined;
      await holding("lock table catalogue.services_offered in share mode", [], async () => {
        both = Promise.all([publish(here), publish(elsewhere)]);
        await stopped(2);
      });
      const outcomes = (await both)?.map((answer) => answer.results.map((r) => r.result).join());
      expect(outcomes?.sort()).toEqual([
        "created,created,created",
        "unchanged,unchanged,unchanged",
      ]);
      expect(
        (
          await inspect<{ name: string }>(
            "select name from catalogue.services_offered where vendor_id = $1 order by name",
            [s.vendorId],
          )
        ).map((row) => row.name),
      ).toEqual(names(3, "Repair"));
    });

    it.each(["the upload first", "the import first"])(
      "an import and an upload that change the same products, in opposite orders, never stop each other: %s",
      async (first) => {
        const s = shop();
        const old = await s.ready(names(2));
        await s.publish(old.importId, old.ids);
        const [one, two] = old.ids.map((id, i) => ({ id, name: names(2)[i] ?? "" }));
        if (one === undefined || two === undefined) throw new Error("two products expected");
        const { importId, ids: items } = await s.ready(names(2), "5.25");
        const isUpload = first === "the upload first";
        const calls = [
          () => s.upload(isUpload ? [one, two] : [two, one], 475),
          () => s.publish(importId, isUpload ? [...items].reverse() : items),
        ];
        if (!isUpload) calls.reverse();
        const sent: Promise<unknown>[] = [];
        await holding(
          "select 1 from catalogue.products where id = $1 for update",
          [one.id],
          async () => {
            for (const [n, send] of calls.entries()) {
              sent.push(send());
              await stopped(n + 1);
            }
          },
        );
        expect((await settled(sent)).codes).toEqual([]);
        // The one that came second wrote last, on both.
        const last = isUpload ? 525 : 475;
        expect((await s.listed()).map((p) => p.price_cents)).toEqual([last, last]);
      },
    );

    it.each([
      [
        "moved to another location",
        "update catalogue.products set location_id = gen_random_uuid()",
      ],
      ["deleted", "delete from catalogue.products"],
      ["renamed", "update catalogue.products set name = 'Something else'"],
    ])(
      "a product that is %s between the check and the write: the item becomes a new listing, and the others go on",
      async (_, change) => {
        const s = shop();
        const old = await s.ready(names(2));
        await s.publish(old.importId, old.ids);
        const [gone = "", kept] = old.ids;
        const { importId, ids: items } = await s.ready(names(3), "5.25");
        let sent: Promise<Published> | undefined;
        await holding(
          `${change} where id = $1`,
          [gone],
          async () => {
            sent = s.publish(importId, items);
            await stopped(1);
          },
          "commit",
        );
        const answer = await sent;
        expect(answer?.results).toEqual([
          { itemId: items[0], result: "created", publishedId: items[0] },
          { itemId: items[1], result: "updated", publishedId: kept },
          { itemId: items[2], result: "created", publishedId: items[2] },
        ]);
        // What became of the first one is not touched.
        const left = (await s.listed()).filter((p) => p.id === gone);
        expect(left.map((p) => p.price_cents)).toEqual(change.startsWith("delete") ? [] : [450]);
      },
    );

    it("a product whose price is changed between the check and the write is weighed by the new one", async () => {
      const s = shop();
      const old = await s.ready(names(1), "5.00");
      await s.publish(old.importId, old.ids);
      const { importId, ids: items } = await s.ready(names(1), "5.25");
      let sent: Promise<Published> | undefined;
      await holding(
        "update catalogue.products set price_cents = 50 where id = $1",
        [old.ids[0]],
        async () => {
          sent = s.publish(importId, items);
          await stopped(1);
        },
        "commit",
      );
      expect((await sent)?.results).toEqual([
        { itemId: items[0], result: "refused", reason: "flagged" },
      ]);
      expect((await s.listed()).map((p) => p.price_cents)).toEqual([50]);
    });

    it("a word that is a mistake: who said it is kept once, and it holds for the listing, its new prices and no other text", async () => {
      const s = shop();
      const log = createLogger({ service: "catalogue-quotes-service", correlationId: uuidv7() });
      const handlers = createHandlers({
        store: postgresStore(hyperdriveConnect(bindings.HYPERDRIVE, log)),
        now: () => Date.now(),
        logger: () => log,
        restricted: { words: ["beer", "gin"], safe: ["root beer"] },
        // Not asked in these calls: a manager's location is in their session, and no photo is sent.
      } as unknown as Deps);
      type Method = "addImportRows" | "saveImportItem" | "publishImport" | "discardImport";
      const send = <T>(method: Method | "upsertProduct", input: object) =>
        handlers[method](
          { actor: s.actor, idempotencyKey: s.key(), ...input },
          { correlationId: uuidv7() },
        ) as Promise<T>;
      const importId = await s.start();
      await send("addImportRows", {
        importId,
        rows: [
          { name: "Beer bread", brand: "Gin & Co", printedPrice: "8.99" },
          { name: "Root beer", printedPrice: "2.99" },
          { name: "Craft beer", printedPrice: "4.99" },
        ],
      });
      const [bread = "", root = "", craft = ""] = (await s.items(importId)).map((i) => i.itemId);
      const fields = { kind: "product", name: "Beer bread", brand: "Gin & Co", priceCents: 899 };
      const say = (mistakenWords: string[], idempotencyKey = s.key()) =>
        send<Item & { restrictedWords?: string[] }>("saveImportItem", {
          ...{ importId, itemId: bread, fields, mistakenWords, idempotencyKey },
        });
      const said = () =>
        inspect<{ listing_id: string }>(
          `select listing_id, word, item_name, staff_id, length(text_key) as key
             from catalogue.mistaken_words where vendor_id = $1 order by said_at, word`,
          [s.vendorId],
        );
      expect((await say(["gin"])).restrictedWords).toEqual(["beer"]);
      const refused = await send<Published>("publishImport", {
        ...{ importId, itemIds: [bread, craft] },
      });
      expect(refused.results.map((r) => r.reason)).toEqual(["flagged", "flagged"]);
      // The same call three times at the same moment.
      const key = s.key();
      const answers = await Promise.all([1, 2, 3].map(() => say(["beer"], key)));
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(answers[0]).toMatchObject({ flags: [], state: "ready" });
      const row = { item_name: "Beer bread", staff_id: s.actor.id, key: 64, listing_id: bread };
      expect(await said()).toEqual([
        { ...row, word: "gin" },
        { ...row, word: "beer" },
      ]);
      const { results } = await send<Published>("publishImport", {
        ...{ importId, itemIds: [bread, root, craft] },
      });
      expect(results.map((r) => r.result)).toEqual(["created", "created", "refused"]);

      const typed = (over: object) =>
        send<{ productId: string }>("upsertProduct", {
          ...{ locationId: s.locationId, category: "groceries", taxCategory: "basic_grocery" },
          ...{ name: "Beer bread", brand: "Gin & Co", priceCents: 950, inStock: true },
          ...over,
        });
      // The import is thrown away; its answer stays with the listing.
      await send("discardImport", { importId });
      await expect(typed({ productId: bread })).resolves.toMatchObject({ productId: bread });
      await expect(typed({ productId: bread, name: "Beer" })).rejects.toMatchObject({
        code: "RESTRICTED_ITEM",
      });
      await expect(typed({})).rejects.toMatchObject({ code: "RESTRICTED_ITEM" });
      const { productId } = await typed({ mistakenWords: ["gin", "beer"] });
      expect((await said()).map((r) => r.listing_id)).toEqual([
        ...[bread, bread, productId, productId],
      ]);
      expect((await s.listed()).map((p) => p.name)).toEqual([
        ...["Beer bread", "Beer bread", "Root beer"],
      ]);
    });

    it("a call that dies between two items leaves none of them live; the same call again lists each once", async () => {
      const s = shop();
      const old = await s.ready(["Item 002"]);
      await s.publish(old.importId, old.ids);
      const { importId, ids: items } = await s.ready(names(5), "5.25");
      const key = s.key();
      let died: Promise<unknown> | undefined;
      // The third listing's id is taken here for as long as the test holds it, so the call has
      // written the first two (one new, one changed) and stops in the third. Then its connection is
      // cut, as when a Worker dies.
      await holding(
        `insert into catalogue.products (id, vendor_id, location_id, name, category, price_cents,
           tax_category, in_stock, active)
         values ($1, $2, $3, 'Held', 'groceries', 100, 'basic_grocery', true, true)`,
        [items[2], uuidv7(), uuidv7()],
        async () => {
          died = expect(s.publish(importId, items, key)).rejects.toMatchObject({
            code: "UNAVAILABLE",
          });
          const [pid] = await stopped(1);
          const [doing] = await inspect<{ query: string }>(
            "select query from pg_stat_activity where pid = $1",
            [pid],
          );
          expect(doing?.query).toContain("insert into catalogue.products");
          await inspect("select pg_terminate_backend($1)", [pid]);
          await died;
        },
      );
      expect(await s.listed()).toEqual([{ id: old.ids[0], name: "Item 002", price_cents: 450 }]);
      expect((await s.items(importId)).map((item) => item.state)).toEqual(items.map(() => "ready"));

      const again = await s.publish(importId, items, key);
      const made = ["created", "updated", "created", "created", "created"];
      expect(again.results.map((r) => r.result)).toEqual(made);
      expect(await s.publish(importId, items, key)).toEqual(again);
      expect((await s.listed()).map((p) => [p.name, p.price_cents])).toEqual(
        names(5).map((name) => [name, 525]),
      );
    });

    it("publishing while the store changes, drops or throws away the drafts: never both, never half", async () => {
      const s = shop();
      const { importId, ids: items } = await s.ready(names(8));
      const [one = ""] = items;
      const [published, dropped, gone] = await Promise.allSettled([
        s.publish(importId, items),
        call<Item>("saveImportItem", {
          ...{ actor: s.actor, importId, itemId: one, drop: true, idempotencyKey: s.key() },
        }),
        call("discardImport", { actor: s.actor, importId, idempotencyKey: s.key() }),
      ]);
      expect(gone.status).toBe("fulfilled");
      const live = (await s.listed()).map((p) => p.id);
      expect(new Set(live).size).toBe(live.length);
      const created =
        published.status === "fulfilled"
          ? published.value.results.flatMap((r) => (r.result === "created" ? [r.itemId] : []))
          : [];
      expect([...live].sort()).toEqual([...created].sort());
      // Dropped and live is the one thing that must not be: one of the two came first.
      if (dropped.status === "fulfilled") expect(live).not.toContain(one);
      await expect(s.publish(importId, items)).rejects.toMatchObject({
        code: "INVALID_TRANSITION",
      });
    });

    it("rows sent twice, and different rows at the same moment: each kept once, at a place of its own", async () => {
      const s = shop();
      const importId = await s.start();
      const batch = (word: string) =>
        names(30, word).map((name) => ({ name, printedPrice: "3.99" }));
      const key = s.key();
      const answers = await Promise.all([
        s.add(importId, batch("A"), key),
        s.add(importId, batch("A"), key),
        s.add(importId, batch("B")),
        s.add(importId, batch("C")),
      ]);
      expect(answers.map((a) => a.accepted)).toEqual([30, 30, 30, 30]);
      const items = await s.items(importId);
      expect(items.map((item) => item.name).sort()).toEqual(
        [...names(30, "A"), ...names(30, "B"), ...names(30, "C")].sort(),
      );
      expect(items.every((item) => item.state === "ready")).toBe(true);
    });

    it("twelve starts at the same moment open ten; one file started five times opens one", async () => {
      const s = shop();
      const { done, codes } = await settled(Array.from({ length: 12 }, () => s.start()));
      expect(new Set(done).size).toBe(10);
      expect(codes).toEqual(["CONFLICT", "CONFLICT"]);
      const other = shop();
      const fileHash = "ab".repeat(32);
      const same = await Promise.all(Array.from({ length: 5 }, () => other.start({ fileHash })));
      expect(new Set(same).size).toBe(1);
    });

    it("another store, its staff and another location's manager find nothing", async () => {
      const s = shop();
      const { importId, ids: items } = await s.ready(names(2));
      const as = (change: object) => ({ actor: { ...s.actor, ...change }, importId });
      const other = shop();
      for (const about of [as(other.actor), as({ locationIds: [uuidv7()] })]) {
        for (const [method, more] of [
          ["getImport", { page: {} }],
          ["publishImport", { itemIds: items, idempotencyKey: s.key() }],
          ["discardImport", { idempotencyKey: s.key() }],
        ] as const) {
          await expect(call(method, { ...about, ...more })).rejects.toMatchObject({
            code: "NOT_FOUND",
          });
        }
      }
      expect(await s.listed()).toEqual([]);
      expect(await s.items(importId)).toHaveLength(2);
    });

    it("the minute's run deletes drafts past their 30 days with their items; one that cannot be deleted stops no other", async () => {
      const s = shop();
      const [stuck, old, young] = [
        await s.ready(names(3)),
        await s.ready(names(3)),
        await s.ready(names(3)),
      ];
      await s.publish(old.importId, old.ids);
      const age = (importId: string, days: number) =>
        inspect(
          `update catalogue.imports set created_at = created_at - $2 * interval '1 day',
             expires_at = expires_at - $2 * interval '1 day' where id = $1`,
          [importId, days],
        );
      await age(stuck.importId, 32);
      await age(old.importId, 31);
      await age(young.importId, 29);
      const left = async () =>
        (
          await inspect<{ id: string; items: number }>(
            `select i.id, count(t.id)::int as items from catalogue.imports i
               left join catalogue.import_items t on t.import_id = i.id
             where i.vendor_id = $1 group by i.id order by i.id`,
            [s.vendorId],
          )
        ).map((row) => [row.id, row.items]);
      const minute = () =>
        worker.scheduled(
          { cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => undefined },
          env,
        );
      // The Worker's clock, held still so that the hour changes only when the test says so.
      const failedAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(failedAt);
      try {
        await holding(
          "select 1 from catalogue.imports where id = $1 for update",
          [stuck.importId],
          minute,
        );
        const kept = [
          [stuck.importId, 3],
          [young.importId, 3],
        ];
        expect(await left()).toEqual(kept);
        // It failed once, so it waits for the next hour (D-252), not for the next minute.
        await minute();
        expect(await left()).toEqual(kept);
        clock.mockReturnValue(failedAt + 3_600_000);
        await minute();
        expect(await left()).toEqual([[young.importId, 3]]);
      } finally {
        clock.mockRestore();
      }
      // What was published stays: only the drafts go.
      expect(await s.listed()).toHaveLength(3);
    }, 30_000);
  },
);
