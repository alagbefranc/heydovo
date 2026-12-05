import type { Address, Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { Deps } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { createMemoryStore } from "./memory-store";

export const meta = () => ({ correlationId: uuidv7() });

/** The value, or a failed test: for an element a test has just put there. */
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}
export const key = (label = "k") => `${label}-${uuidv7()}`;

export const START = Date.parse("2026-12-03T12:00:00.000Z");
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** A served area for the tests: a circle (metres) around downtown Winnipeg. */
export const CENTRE = { lat: 49.8951, lng: -97.1384 };
export const RADIUS_M = 10_000;

export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export const ADDRESS: Address = {
  line1: "100 Main St",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 1A1",
  country: "CA",
};

/** Everything the handlers need, in memory, with fakes that record what they were asked. */
export function setup(options: { geocoded?: { lat: number; lng: number } | null } = {}) {
  let clock = START;
  const now = () => clock;
  const memory = createMemoryStore(now);
  const lines: string[] = [];
  const geocodeCalls: { address: Address; language: string }[] = [];
  const reviewItems: { userId: string; requestId: string; missing: string[] }[] = [];
  const control = {
    point: options.geocoded === undefined ? CENTRE : options.geocoded,
    openOrders: false,
    servedFails: false,
    reviewFails: false,
  };
  const deps: Deps = {
    store: memory.store,
    now,
    logger: (correlationId) =>
      createLogger({ service: "user-service", correlationId, sink: (line) => lines.push(line) }),
    geocoder: {
      geocode(address, language) {
        geocodeCalls.push({ address, language });
        return Promise.resolve(
          control.point === null
            ? undefined
            : { point: control.point, placeId: "dXJuOm1ieGFkcjp0ZXN0" },
        );
      },
    },
    servedArea: {
      contains({ point }) {
        if (control.servedFails) return Promise.reject(new Error("down"));
        return Promise.resolve(metresBetween(point, CENTRE) <= RADIUS_M);
      },
    },
    openOrders: { hasOpen: () => Promise.resolve(control.openOrders) },
    reviewItems: {
      openErasureOverdue(item) {
        if (control.reviewFails) return Promise.reject(new Error("down"));
        reviewItems.push(item);
        return Promise.resolve();
      },
    },
  };
  const h = createHandlers(deps);
  return {
    h,
    deps,
    memory,
    lines,
    geocodeCalls,
    reviewItems,
    control,
    advance: (ms: number) => {
      clock += ms;
    },
    /** An event from another service, as its envelope arrives on the queue. */
    deliver: async <Type extends string, Data extends z.ZodType>(
      def: EventDef<Type, Data>,
      data: z.input<Data>,
    ): Promise<{ envelope: Envelope; outcome: unknown }> => {
      const envelope = buildEnvelope(
        def,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
        now,
      );
      return { envelope, outcome: await h.handleEvent(JSON.parse(JSON.stringify(envelope))) };
    },
    events: (type: string) => memory.state.events.filter((e) => e.type === type),
  };
}

/** A pending user by phone. */
export async function pendingUser(t: ReturnType<typeof setup>, phoneE164 = "+12045550142") {
  const out = (await t.h.createPending({ phoneE164, idempotencyKey: key() }, meta())) as {
    user: { userId: string };
  };
  return out.user.userId;
}
