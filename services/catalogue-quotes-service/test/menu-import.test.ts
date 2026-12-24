import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";
import { describe, expect, it } from "vitest";

import type { Deps } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { meta, must, setup } from "./helpers";

/**
 * The menu import (the owner, 2026-12-23) is in the contract and not built. A service implements
 * every method of its contract in the same change (D-119 item 4), so each one checks its input and
 * answers UNAVAILABLE, and touches nothing. The import's own pull request replaces this file.
 */
const NOT_BUILT = [
  "startImport",
  "addImportRows",
  "addImportPage",
  "getImport",
  "listImports",
  "saveImportItem",
  "publishImport",
  "discardImport",
] as const;

/** The handlers over dependencies that note every use of the database, a service or a file. */
function watched() {
  const { deps, lines } = setup();
  const touched: string[] = [];
  const watch = <T extends object>(name: string, target: T): T =>
    new Proxy(target, {
      get: (from, property, receiver) => {
        touched.push(`${name}.${String(property)}`);
        return Reflect.get(from, property, receiver) as unknown;
      },
    });
  const h = createHandlers({
    ...deps,
    store: watch("store", deps.store),
    vendors: watch("vendors", deps.vendors),
    pictures: watch("pictures", deps.pictures),
    photos: watch("photos", deps.photos),
  } satisfies Deps);
  return { h, touched, lines };
}

describe("the menu import, in the contract and not built", () => {
  it.each(NOT_BUILT)("%s answers UNAVAILABLE, reading and writing nothing", async (method) => {
    const examples = must(RPC_FIXTURES["catalogue-quotes-service"]?.[method]);
    const { h, touched, lines } = watched();
    await expect(h[method](must(examples.input.valid[0]), meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
      status: 503,
    });
    expect(touched).toEqual([]);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({ level: "info", method, code: "UNAVAILABLE" }),
    ]);
  });

  it.each(NOT_BUILT)("%s still refuses an input that breaks its contract", async (method) => {
    const { h, touched } = watched();
    await expect(h[method]({}, meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(touched).toEqual([]);
  });

  /**
   * "This word is a mistake" (the owner, 2026-12-23) on a typed product, not built either: there is
   * no word list and nowhere to keep who said it. Refused, never ignored, so no store believes it
   * was recorded.
   */
  it("upsertProduct refuses `mistakenWords`, reading and writing nothing", async () => {
    const examples = must(RPC_FIXTURES["catalogue-quotes-service"]?.["upsertProduct"]);
    const { h, touched } = watched();
    await expect(
      h.upsertProduct(
        { ...(must(examples.input.valid[0]) as object), mistakenWords: ["example"] },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    expect(touched).toEqual([]);
  });

  it("the watch itself works: a built method is seen to touch the database", async () => {
    const examples = must(RPC_FIXTURES["catalogue-quotes-service"]?.["getProducts"]);
    const { h, touched } = watched();
    await h.getProducts(must(examples.input.valid[0]), meta());
    expect(touched.length).toBeGreaterThan(0);
  });
});
