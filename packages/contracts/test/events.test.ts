import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ALL_EVENTS,
  envelopeFor,
  EventType,
  privacyEvents,
  ServiceName,
  userServiceEvents,
} from "../src";
import { EVENT_FIXTURES, sample } from "./fixtures";

const services = new Set<string>(ServiceName.options);

const wrap = (type: string, version: number, data: unknown) => ({
  id: sample.orderId,
  type,
  version,
  occurredAt: sample.time,
  correlationId: sample.correlationId,
  idempotencyKey: sample.idempotencyKey,
  actor: { kind: "system" },
  data,
});

describe.each(ALL_EVENTS.map((def) => [def.type, def] as const))("event %s", (type, def) => {
  const examples = EVENT_FIXTURES[type];

  it("has at least one valid and one invalid example", () => {
    expect(examples, `no fixtures for ${type}`).toBeDefined();
    expect(examples?.valid.length).toBeGreaterThan(0);
    expect(examples?.invalid.length).toBeGreaterThan(0);
  });

  it("accepts every valid example, alone and inside its envelope", () => {
    for (const example of examples?.valid ?? []) {
      const result = def.data.safeParse(example);
      expect(result.error?.issues, `${type}: a valid example was rejected`).toBeUndefined();
      expect(envelopeFor(def).safeParse(wrap(type, def.version, example)).success).toBe(true);
    }
  });

  it("rejects every invalid example", () => {
    for (const example of examples?.invalid ?? []) {
      expect(
        def.data.safeParse(example).success,
        `${type}: accepted ${JSON.stringify(example)}`,
      ).toBe(false);
    }
  });

  it("rejects an envelope that claims another type or version", () => {
    const valid = examples?.valid[0];
    expect(envelopeFor(def).safeParse(wrap("other.thing", def.version, valid)).success).toBe(false);
    expect(envelopeFor(def).safeParse(wrap(type, def.version + 1, valid)).success).toBe(false);
  });

  it("is well formed", () => {
    expect(EventType.safeParse(type).success).toBe(true);
    expect(def.version).toBeGreaterThanOrEqual(1);
    expect(def.producers.length).toBeGreaterThan(0);
    expect(def.consumers.length).toBeGreaterThan(0);
    for (const name of [...def.producers, ...def.consumers]) expect(services.has(name)).toBe(true);
    const fields = def.data instanceof z.ZodObject ? Object.keys(def.data.shape) : [];
    for (const field of def.sensitive)
      expect(fields, `${type}: unknown sensitive field`).toContain(field);
  });
});

describe("the event registry", () => {
  it("has fixtures only for events that exist", () => {
    const known = new Set(ALL_EVENTS.map((def) => def.type));
    for (const type of Object.keys(EVENT_FIXTURES)) expect(known.has(type), type).toBe(true);
  });
});

describe("erasure (docs/ALGORITHMS.md §22)", () => {
  const consumers: readonly string[] = userServiceEvents["user.closed"].consumers;
  const answers: readonly string[] = privacyEvents["privacy.erasure_completed"].producers;

  it("every service user.closed is sent to may answer it, and user-service answers for itself", () => {
    expect([...answers].sort()).toEqual([...consumers, "user-service"].sort());
  });

  it("the catalogue is told when an account closes and answers: it holds quote requests (D-212)", () => {
    expect(consumers).toContain("catalogue-quotes-service");
    expect(answers).toContain("catalogue-quotes-service");
  });

  it("the Muse connector is on the list only once it is a Worker that can answer (D-241)", () => {
    // It holds nothing and answers nobody until it is built, so an erasure that waited for it would
    // never complete. The day it has a Worker config it holds links and tokens: put it back on both
    // lists (and in docs/ALGORITHMS.md §22) in that change.
    const worker = new URL(
      "../../../services/mcp-connector-service/wrangler.jsonc",
      import.meta.url,
    );
    expect(consumers.includes("mcp-connector-service")).toBe(existsSync(worker));
  });
});
