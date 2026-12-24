import {
  IMPORT_CELL_MAX,
  IMPORT_DESCRIPTION_MAX,
  IMPORT_MAX_ROWS,
  IMPORT_PRICE_TEXT_MAX,
  IMPORT_TEXT_MAX,
  PRODUCT_IMAGE_MAX_BASE64,
} from "@heydovo/contracts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { bodyFor, errorOf, makeWorld, routeOf, routesBy } from "./helpers";
import type { World } from "./helpers";
import { DEFAULT_MAX_BODY_BYTES } from "../src/routes";
import type { Route } from "../src/routes";

/**
 * The menu import's routes (D-221, D-238): catalogue-quotes-service's eight methods for a store's
 * owner and managers. The routes come from the contract; this pins what the contract says of them,
 * and the two bodies that are larger than the 64 KiB every other route takes. Roles, the store's
 * status and a forged actor are checked for every vendor route in test/authz.test.ts.
 */

const importRoute = (name: string) => routeOf(`catalogue-quotes-service.${name}`);
const rowsRoute = importRoute("addImportRows");
const photoRoute = importRoute("addImportPage");

const WRITES = [
  "startImport",
  "addImportRows",
  "addImportPage",
  "saveImportItem",
  "publishImport",
  "discardImport",
];
const READS = ["getImport", "listImports"];

const reached = (world: World, route: Route) =>
  world.serviceCalls().filter((call) => call.method === route.name);
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("the eight import routes, as the contract says", () => {
  it("are these eight, for the owner and managers of an approved store, the actor from the session", () => {
    const routes = routesBy((route) => /import/i.test(route.name));
    expect(routes.map((route) => route.name).sort()).toEqual([...WRITES, ...READS].sort());
    for (const route of routes) {
      expect(route.binding, route.id).toBe("CATALOGUE_QUOTES_VENDOR_PORTAL");
      expect(route.web, route.id).toMatchObject({
        app: "vendor-portal",
        proof: { kind: "vendor_session", roles: ["owner", "manager"], vendorStatus: "approved" },
        supplied: ["actor"],
        turnstile: false,
      });
    }
  });

  it.each([...WRITES, ...READS])(
    "%s counts on its own limiter: strict for a photo, standard for the rest",
    async (name) => {
      const route = importRoute(name);
      const world = await makeWorld();
      expect((await world.send(route)).status).toBe(200);
      const strict = name === "addImportPage";
      const [used, unused] = strict
        ? [world.limiters.strict, world.limiters.standard]
        : [world.limiters.standard, world.limiters.strict];
      // Per IP, then per subject.
      expect(used.keys).toHaveLength(2);
      expect(used.keys.every((key) => key.startsWith(`${route.id}|`))).toBe(true);
      expect(unused.keys).toHaveLength(0);
    },
  );

  it.each(WRITES)("%s needs an idempotency key, and passes it on as sent", async (name) => {
    const route = importRoute(name);
    expect(route.def.idempotency).toBe("key");
    const world = await makeWorld();
    const { idempotencyKey: _left, ...keyless } = bodyFor(route);
    const refused = await world.send(route, { body: keyless });
    expect(refused.status).toBe(400);
    expect(reached(world, route)).toHaveLength(0);
    const sent = { ...keyless, idempotencyKey: "import-key-0001" };
    expect((await world.send(route, { body: sent })).status).toBe(200);
    expect(reached(world, route)[0]?.input).toMatchObject({ idempotencyKey: "import-key-0001" });
  });

  it.each(READS)("%s is a read: it takes no idempotency key", (name) => {
    expect(importRoute(name).def).toMatchObject({ kind: "read", idempotency: "none" });
  });
});

describe("the import's body limits (D-238)", () => {
  /** 3 bytes in UTF-8: the most one character the contract counts can take. */
  const wide = (length: number) => "字".repeat(length);
  /** Every field a row may have, each as long as a draft keeps it. */
  const fullRow = {
    kind: "product",
    section: wide(IMPORT_TEXT_MAX),
    name: wide(IMPORT_TEXT_MAX),
    description: wide(IMPORT_DESCRIPTION_MAX),
    category: "c".repeat(40),
    brand: wide(IMPORT_TEXT_MAX),
    sizeLabel: wide(IMPORT_TEXT_MAX),
    unit: wide(IMPORT_TEXT_MAX),
    printedPrice: wide(IMPORT_PRICE_TEXT_MAX),
    taxCategory: "t".repeat(40),
    inStock: false,
    stockQty: 100_000,
  };
  const rowsBody = (rows: unknown[]) => ({
    ...bodyFor(rowsRoute),
    rows,
    idempotencyKey: "k".repeat(128),
  });

  it("are larger for the rows and the photo only", () => {
    expect(rowsRoute.maxBodyBytes).toBe(1_133_536);
    expect(photoRoute.maxBodyBytes).toBe(PRODUCT_IMAGE_MAX_BASE64 + DEFAULT_MAX_BODY_BYTES);
    for (const name of [...WRITES, ...READS]) {
      if (name === "addImportRows" || name === "addImportPage") continue;
      expect(importRoute(name).maxBodyBytes, name).toBe(DEFAULT_MAX_BODY_BYTES);
    }
  });

  it("a full row, as these tests build it, has every field of the contract's row", () => {
    const { rows } = (rowsRoute.body as z.ZodObject).shape as unknown as {
      rows: z.ZodArray<z.ZodObject>;
    };
    expect(Object.keys(fullRow).sort()).toEqual(Object.keys(rows.element.shape).sort());
  });

  it("100 full rows reach the service whole", async () => {
    const body = rowsBody(Array<unknown>(IMPORT_MAX_ROWS).fill(fullRow));
    expect(bytesOf(body)).toBeLessThanOrEqual(rowsRoute.maxBodyBytes);
    const world = await makeWorld();
    const response = await world.send(rowsRoute, { body });
    expect(response.status).toBe(200);
    expect((reached(world, rowsRoute)[0]?.input as { rows: unknown[] }).rows).toEqual(body.rows);
  });

  it("one row fits with every cell as long as a spreadsheet's can be, so the page can always send fewer", async () => {
    const cell = wide(IMPORT_CELL_MAX);
    const row = {
      section: cell,
      name: cell,
      description: cell,
      brand: cell,
      sizeLabel: cell,
      unit: cell,
      printedPrice: cell,
    };
    const world = await makeWorld();
    expect((await world.send(rowsRoute, { body: rowsBody([row]) })).status).toBe(200);
    expect(reached(world, rowsRoute)).toHaveLength(1);
  });

  it("100 rows past the limit: 400, nothing reaches the service", async () => {
    const long = { ...fullRow, description: wide(IMPORT_DESCRIPTION_MAX * 2) };
    const world = await makeWorld();
    const response = await world.send(rowsRoute, {
      body: rowsBody(Array<unknown>(IMPORT_MAX_ROWS).fill(long)),
    });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).code).toBe("VALIDATION_FAILED");
    expect(world.calls()).toHaveLength(0);
  });

  it("a list of hundreds of thousands of rows is refused as one thing wrong, never listed row by row", async () => {
    const rows = Array<unknown>(300_000).fill({});
    const world = await makeWorld();
    const response = await world.send(rowsRoute, { body: { ...bodyFor(rowsRoute), rows } });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).details).toEqual({
      issues: [{ path: "rows", message: "Invalid" }],
    });
    expect(world.calls()).toHaveLength(0);
  });

  it("the largest photo the contract allows is let through, and one over is not", async () => {
    const photo = (length: number) => ({
      ...bodyFor(photoRoute),
      contentBase64: `/9j/4AAQSkZJRgAB${"A".repeat(length - 16)}`,
    });
    const world = await makeWorld();
    const largest = await world.send(photoRoute, { body: photo(PRODUCT_IMAGE_MAX_BASE64 - 4) });
    expect(largest.status).toBe(200);
    const over = await world.send(photoRoute, { body: photo(PRODUCT_IMAGE_MAX_BASE64 + 80_000) });
    expect(over.status).toBe(400);
    expect((await errorOf(over)).code).toBe("VALIDATION_FAILED");
    // Over the contract's length but inside the body limit: the contract refuses it.
    const longer = await world.send(photoRoute, { body: photo(PRODUCT_IMAGE_MAX_BASE64 + 4) });
    expect(longer.status).toBe(400);
    expect((await errorOf(longer)).code).toBe("VALIDATION_FAILED");
    expect(reached(world, photoRoute)).toHaveLength(1);
  });
});

describe("a large body is read no further than it must be (D-194, D-238)", () => {
  const CHUNK = 16 * 1024;
  /** An endless body that counts what was taken from it. */
  function endless() {
    const taken = { bytes: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          taken.bytes += CHUNK;
          controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
        },
        cancel() {
          taken.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { taken, stream };
  }
  async function sendEndless(world: World, route: Route, headers: Record<string, string> = {}) {
    const { taken, stream } = endless();
    const request = new Request(`https://api.heydovo.test${route.path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(await world.credentialsFor(route)),
        ...headers,
      },
      body: stream,
      cf: { country: "CA" },
    });
    return { response: await world.gateway(request), taken };
  }

  it.each([rowsRoute, photoRoute])(
    "$name: a declared length over the limit is refused unread",
    async (route) => {
      const world = await makeWorld();
      const { response, taken } = await sendEndless(world, route, {
        "content-length": String(route.maxBodyBytes + 1),
      });
      expect(response.status).toBe(400);
      expect(taken.bytes).toBe(0);
      expect(world.calls()).toHaveLength(0);
    },
  );

  it.each([rowsRoute, photoRoute])(
    "$name: with no declared length, reading stops at the limit",
    async (route) => {
      const world = await makeWorld();
      const { response, taken } = await sendEndless(world, route);
      expect(response.status).toBe(400);
      expect(taken.cancelled).toBe(true);
      expect(taken.bytes).toBeGreaterThan(route.maxBodyBytes);
      expect(taken.bytes).toBeLessThanOrEqual(route.maxBodyBytes + 2 * CHUNK);
      expect(world.calls()).toHaveLength(0);
    },
  );

  it.each([rowsRoute, photoRoute])(
    "$name: a sender over its per-IP limit is refused unread",
    async (route) => {
      const world = await makeWorld({ limits: { standard: 0, strict: 0 } });
      const { response, taken } = await sendEndless(world, route);
      expect(response.status).toBe(429);
      expect(taken.bytes).toBe(0);
    },
  );
});
