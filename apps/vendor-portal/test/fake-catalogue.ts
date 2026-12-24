import { ERROR_CODES, catalogueQuotesMethods } from "@heydovo/contracts";

import type { Answer } from "../src/lib/client";

/**
 * catalogue-quotes-service for the tests of "Add many at once", without its Worker and Postgres:
 * the service's own handlers, over the in-memory store its unit tests use
 * (services/catalogue-quotes-service/test/helpers.ts), so its keys, its states and its checks are
 * the real ones and cannot drift from what the page is tested on. A call's answer can be lost,
 * refused or held back on purpose (`odd`). The real Worker, gateway and Postgres are in
 * e2e-real/import.spec.ts.
 */
export const AT = "0190c5a0-0000-7000-8000-0000000000a1";
export const idOf = (n: number): string => `0190c5a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
export const no = (status: number, code: string): Answer => ({ ok: false, status, code });
/** The connection dropped. */
export const LOST = no(0, "UNAVAILABLE");

/** A product as the service's store holds it; only what these tests read. */
export interface Held {
  id: string;
  locationId: string;
  name: string;
  description?: string | undefined;
  category: string;
  brand?: string | undefined;
  sizeLabel?: string | undefined;
  priceCents: number;
  salePriceCents?: number | undefined;
  taxCategory: string;
  inStock: boolean;
  stockQty?: number | undefined;
  active: boolean;
  updatedAt: Date;
}
type Body = Record<string, unknown>;

/** What is used of the service's test helpers. */
interface Backend {
  h: Record<string, (input: Body, meta: { correlationId: string }) => Promise<unknown>>;
  memory: {
    state: { products: Held[]; mistaken: { word: string; itemName: string; staffId: string }[] };
    seed: (change: (state: { products: Held[] }) => void) => void;
  };
  addVendor: (vendor: Body) => { vendorId: string };
  actorOf: (vendor: { vendorId: string }, over?: Body) => { id: string };
  now: () => number;
  advance: (ms: number) => void;
}

/**
 * Loaded by its address, not by name: the other service's files are checked by its own typecheck,
 * under the Workers' types, not by this one's.
 */
const HELPERS = new URL(
  "../../../services/catalogue-quotes-service/test/helpers.ts",
  import.meta.url,
).href;

export async function service(
  start: Partial<Held>[] = [],
  {
    words,
    locations = [AT],
  }: {
    /** A list of words made up for the test: the service's own is empty until the owner has one. */
    words?: { words: string[]; safe: string[] };
    locations?: string[];
  } = {},
) {
  const { setup } = (await import(/* @vite-ignore */ HELPERS)) as {
    setup: (options: object) => Backend;
  };
  const back = setup(words === undefined ? {} : { restricted: words });
  const [locationId, ...otherLocationIds] = locations;
  const vendor = back.addVendor({ kind: "product", locationId, otherLocationIds });
  const owner = back.actorOf(vendor);
  let nextId = 0;

  const store = {
    calls: [] as { method: string; body: Body }[],
    waits: [] as number[],
    /** Answers a call instead of the service, or after it ("lost": it landed, nobody heard). */
    odd: (_method: string, _n: number): Answer | "lost" | undefined => undefined,
    /** Who is asking: another member of the store's team, say. */
    actor: owner,
    actorOf: (over: Body) => back.actorOf(vendor, over),
    /** The store's products, in the order they came. */
    get rows(): Held[] {
      return back.memory.state.products;
    },
    /** Who said which word is a mistake. */
    get mistaken() {
      return back.memory.state.mistaken;
    },
    advance: back.advance,
    of: (method: string) => store.calls.filter((call) => call.method === method),
    /** What the service answers somebody else: not among the page's calls, and never odd. */
    answer: async (method: string, body: Body): Promise<unknown> => {
      const answer = await answerTo(method, body);
      if (!answer.ok) throw new Error(answer.code);
      return answer.body;
    },
    row: (name: string): Held | undefined => store.rows.find((one) => one.name === name),
    /** Somebody changes one, or adds one, by hand. */
    touch: (name: string, change: Partial<Held>): void => {
      back.advance(1);
      back.memory.seed(({ products }) => {
        for (const one of products)
          if (one.name === name) Object.assign(one, change, { updatedAt: new Date(back.now()) });
      });
    },
    add: (change: Partial<Held>): void => {
      back.advance(1);
      nextId += 1;
      const at = new Date(back.now());
      back.memory.seed(({ products }) => {
        products.push({
          ...{ id: idOf(nextId), vendorId: vendor.vendorId, locationId: locationId ?? AT },
          ...{ name: "Rice", category: "groceries", priceCents: 1299, taxCategory: "grocery" },
          ...{ inStock: true, active: true, imageKeys: ["k"], createdAt: at, updatedAt: at },
          ...change,
        });
      });
    },
    door: {
      newKey: () => crypto.randomUUID(),
      wait: (ms: number) => {
        store.waits.push(ms);
        return Promise.resolve();
      },
      post: (path: string, body: unknown): Promise<Answer> => {
        const method = path.slice(path.lastIndexOf("/") + 1);
        // As it travels: what is undefined is left out.
        const sent = JSON.parse(JSON.stringify(body)) as Body;
        store.calls.push({ method, body: sent });
        const odd = store.odd(method, store.of(method).length);
        if (odd !== undefined && odd !== "lost") return Promise.resolve(odd);
        const answer = next.then(() => answerTo(method, sent));
        next = answer;
        return odd === "lost" ? answer.then(() => LOST) : answer;
      },
    },
  };
  /** One after the other, as the locks of the real one have two calls for one import run. */
  let next: Promise<unknown> = Promise.resolve();

  async function answerTo(method: string, body: Body): Promise<Answer> {
    back.advance(1);
    // The gateway takes a body that names no actor, and says who it is from the session.
    if (!(method in catalogueQuotesMethods) || "actor" in body) return no(404, "NOT_FOUND");
    const handle = back.h[method];
    if (handle === undefined) return no(404, "NOT_FOUND");
    try {
      const answer = await handle(
        { actor: store.actor, ...body },
        { correlationId: crypto.randomUUID() },
      );
      return { ok: true, status: 200, body: JSON.parse(JSON.stringify(answer)) };
    } catch (error) {
      const { code } = error as { code?: string };
      const known = Object.entries(ERROR_CODES).find(([name]) => name === code);
      if (known === undefined) throw error;
      return no(known[1], known[0]);
    }
  }

  for (const one of start) store.add(one);
  return store;
}
export type Service = Awaited<ReturnType<typeof service>>;
