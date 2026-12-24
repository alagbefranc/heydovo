import { vendorServiceMethods } from "@heydovo/contracts";
import type { Envelope, EventDef, VendorActor } from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import type { z } from "zod";

import type { Deps, Embedder, PhotoStorage, Pictures } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { RESTRICTED_WORDS } from "../src/restricted-words";
import type { RestrictedWords } from "../src/restricted-words";
import { createMemoryStore } from "./memory-store";

export const meta = () => ({ correlationId: uuidv7() });
export const key = (label = "k") => `${label}-${uuidv7()}`;

export function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

export const START = Date.parse("2026-12-03T12:00:00.000Z");
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Downtown Winnipeg, where the customer is. */
export const HOME = { lat: 49.8951, lng: -97.1384 };

/** A vendor in the fake directory: where its store is, and its profile's figures. */
export interface FakeVendor {
  vendorId: string;
  locationId: string;
  /** Its other locations (getVendor's profile lists them all). */
  otherLocationIds?: string[];
  kind: "product" | "service";
  distanceM: number;
  name?: string;
  status?: "approved" | "paused" | "applied";
  ratingAvg?: number;
  ratingCount?: number;
  acceptRate?: number;
  onTimeRate?: number;
  /** getVendor refuses it (NOT_FOUND), as a profile that cannot be read. */
  profileFails?: boolean;
  /** Minutes from the asked time to the first free slot (trades). */
  firstSlotMin?: number;
}

/**
 * A deterministic embedder: one dimension per known word, so "cassava flakes" lands near garri
 * when the fixture says they mean the same. Records what it embedded.
 */
export function fakeEmbedder(
  vocabulary: Record<string, readonly string[]>,
  model = "test-embed",
): Embedder & { calls: string[]; fail: boolean } {
  const dims = Object.keys(vocabulary);
  const self = {
    model,
    calls: [] as string[],
    fail: false,
    embed(text: string) {
      self.calls.push(text);
      if (self.fail) return Promise.reject(new Error("embedder down"));
      const lower = text.toLowerCase();
      const v = dims.map((d) => ((vocabulary[d] ?? []).some((w) => lower.includes(w)) ? 1 : 0));
      // Never a zero vector (cosine needs a length).
      return Promise.resolve([...v, 0.01]);
    },
  };
  return self;
}

/** A location of a store as vendor-service's profile lists it. */
const profileLocation = (locationId: string) => ({
  locationId,
  address: {
    line1: "1 Main St",
    city: "Winnipeg",
    province: "MB" as const,
    postalCode: "R3C 1A1",
    country: "CA" as const,
  },
  point: HOME,
  timezone: "America/Winnipeg",
  pickupEnabled: true,
  deliveryEnabled: true,
  selfDeliveryEnabled: false,
  deliveryRadiusM: 8000,
  pickupHoldMinutes: 1440,
  paused: false,
  hours: [],
  closures: [],
});

/**
 * The picture service in memory: "re-encoded" is a JPEG's first bytes and a mark naming the size
 * and what it was made from, so a test can tell the new copies from the bytes sent.
 * test/adapters.test.ts runs the real adapter against the local Cloudflare Images simulator.
 */
export function fakePictures() {
  const mark = (size: string, from: Uint8Array) =>
    Uint8Array.from([
      0xff,
      0xd8,
      0xff,
      ...new TextEncoder().encode(`${size}:${String(from.byteLength)}`),
    ]);
  const self = {
    calls: 0,
    unreadable: false,
    fail: undefined as Error | undefined,
    /** Runs while a photo is being encoded: something else happening meanwhile. */
    during: undefined as (() => unknown) | undefined,
    async encode(bytes: Uint8Array) {
      self.calls += 1;
      await self.during?.();
      if (self.fail !== undefined) throw self.fail;
      if (self.unreadable) return undefined;
      return { large: mark("large", bytes), small: mark("small", bytes) };
    },
  };
  return self satisfies Pictures;
}

/** The private bucket in memory. */
export function fakePhotos() {
  const files = new Map<string, Uint8Array>();
  const self = {
    files,
    /** Throws on a put or a delete of a key that matches. */
    failOn: undefined as RegExp | undefined,
    put(key: string, bytes: Uint8Array) {
      if (self.failOn?.test(key) === true) return Promise.reject(new Error("bucket down"));
      files.set(key, bytes);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(files.get(key)),
    delete(keys: readonly string[]) {
      if (keys.some((k) => self.failOn?.test(k) === true)) {
        return Promise.reject(new Error("bucket down"));
      }
      for (const k of keys) files.delete(k);
      return Promise.resolve();
    },
  };
  return self satisfies PhotoStorage;
}

/** Everything the handlers need, in memory, with vendor-service as packages/sdk's typed fake. */
export function setup(options: { embedder?: Embedder; restricted?: RestrictedWords } = {}) {
  let clock = START;
  const now = () => clock;
  const memory = createMemoryStore(now);
  const lines: string[] = [];
  const vendors: FakeVendor[] = [];
  const pictures = fakePictures();
  const photos = fakePhotos();
  const fake = createFake(vendorServiceMethods, {
    listCandidates: (input) => ({
      items: vendors
        .filter((v) => v.kind === input.kind && (v.status ?? "approved") === "approved")
        .sort((a, b) => a.distanceM - b.distanceM)
        .map((v) => ({ vendorId: v.vendorId, locationId: v.locationId, distanceM: v.distanceM })),
    }),
    getVendor: (input) => {
      const v = vendors.find((x) => x.vendorId === input.vendorId);
      if (v === undefined || v.profileFails === true) throw fakeError("NOT_FOUND");
      return {
        vendorId: v.vendorId,
        kind: v.kind,
        legalName: `${v.name ?? "Store"} Inc.`,
        displayName: v.name ?? "Store",
        status: v.status ?? "approved",
        categories: [],
        ratingCount: v.ratingCount ?? 0,
        ...(v.ratingAvg === undefined ? {} : { ratingAvg: v.ratingAvg }),
        ...(v.acceptRate === undefined ? {} : { acceptRate: v.acceptRate }),
        ...(v.onTimeRate === undefined ? {} : { onTimeRate: v.onTimeRate }),
        locations: [v.locationId, ...(v.otherLocationIds ?? [])].map(profileLocation),
        documents: [],
        createdAt: new Date(START - 100 * DAY).toISOString(),
      };
    },
    getAvailability: (input) => {
      const v = vendors.find((x) => x.vendorId === input.vendorId);
      const from = Date.parse(input.range.from);
      return {
        vendorId: input.vendorId,
        slots:
          v?.firstSlotMin === undefined
            ? []
            : [
                {
                  startsAt: new Date(from + v.firstSlotMin * MINUTE).toISOString(),
                  endsAt: new Date(from + (v.firstSlotMin + 60) * MINUTE).toISOString(),
                },
              ],
      };
    },
  });
  const deps: Deps = {
    store: memory.store,
    now,
    logger: (correlationId) =>
      createLogger({
        service: "catalogue-quotes-service",
        correlationId,
        sink: (line) => lines.push(line),
      }),
    vendors: createRpcClient(vendorServiceMethods, fake.stub, {
      caller: "catalogue-quotes-service",
      methods: ["listCandidates", "getVendor", "getAvailability"],
      sleep: () => Promise.resolve(),
    }),
    embedder: options.embedder,
    pictures,
    photos,
    restricted: options.restricted ?? RESTRICTED_WORDS,
  };
  const h = createHandlers(deps);

  /** A vendor approved in the cache (from its event) and listed by the fake directory. */
  const addVendor = (v: Partial<FakeVendor> & { kind?: "product" | "service" } = {}) => {
    const full: FakeVendor = {
      vendorId: uuidv7(),
      locationId: uuidv7(),
      kind: "product",
      distanceM: 1000,
      ...v,
    };
    vendors.push(full);
    memory.seed((s) =>
      s.vendors.set(full.vendorId, {
        kind: full.kind,
        status: full.status ?? "approved",
        at: START - DAY,
      }),
    );
    return full;
  };

  const actorOf = (
    v: FakeVendor,
    over: Partial<z.input<typeof VendorActor>> = {},
  ): z.input<typeof VendorActor> => ({
    kind: "vendor",
    id: uuidv7(),
    vendorId: v.vendorId,
    role: "owner",
    locationIds: [v.locationId],
    vendorStatus: v.status ?? "approved",
    via: "portal",
    ...over,
  });

  return {
    h,
    deps,
    memory,
    lines,
    vendors,
    fake,
    pictures,
    photos,
    addVendor,
    actorOf,
    now,
    advance: (ms: number) => {
      clock += ms;
    },
    deliver: async <Type extends string, Data extends z.ZodType>(
      def: EventDef<Type, Data>,
      data: z.input<Data>,
      at = clock,
    ): Promise<{ envelope: Envelope; outcome: unknown }> => {
      const envelope = buildEnvelope(
        def,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
        () => at,
      );
      return { envelope, outcome: await h.handleEvent(JSON.parse(JSON.stringify(envelope))) };
    },
    events: (type: string) => memory.state.events.filter((e) => e.type === type),
  };
}

export type Setup = ReturnType<typeof setup>;

/** A product as a vendor lists it (upsertProduct's input without the actor and key). */
export function productInput(v: FakeVendor, over: Record<string, unknown> = {}) {
  return {
    locationId: v.locationId,
    name: "Garri (white)",
    category: "groceries",
    priceCents: 899,
    taxCategory: "basic_grocery",
    inStock: true,
    ...over,
  };
}

export async function listProduct(
  t: Setup,
  v: FakeVendor,
  over: Record<string, unknown> = {},
): Promise<string> {
  const out = (await t.h.upsertProduct(
    { actor: t.actorOf(v), ...productInput(v, over), idempotencyKey: key() },
    meta(),
  )) as { productId: string };
  return out.productId;
}
