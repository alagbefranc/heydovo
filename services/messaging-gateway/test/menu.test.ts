import { MESSAGING_MENU_ENTRYPOINT, messagingGatewayMethods } from "@heydovo/contracts";
import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalogueQuotesMenuApi } from "../src/index";

/**
 * Reading a store's menu photo (the owner, 2026-12-23) is in the contract and not built. A service
 * implements every method of its contract in the same change (D-119 item 4), so `readMenuPage`
 * checks its input and answers UNAVAILABLE. The pull request that reads photos replaces this file.
 */
type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const examples = RPC_FIXTURES["messaging-gateway"]?.["readMenuPage"];
const photo = examples?.input.valid[0] as Record<string, unknown>;
const meta = { correlationId: "00000000-0000-7000-8000-0000000000c0" };

/** Awaited here: a Workers RPC promise handed on as it is leaves its rejection unhandled. */
const read = async (input: unknown, about: unknown = meta): Promise<unknown> => {
  const fn = (exports as unknown as Record<string, Stub | undefined>)[MESSAGING_MENU_ENTRYPOINT]?.[
    "readMenuPage"
  ];
  if (fn === undefined) throw new Error(`no stub for ${MESSAGING_MENU_ENTRYPOINT}`);
  return await fn(input, about);
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the CatalogueQuotesMenuApi entrypoint: in the contract, not built", () => {
  it("exposes readMenuPage and nothing else, for catalogue-quotes-service alone", () => {
    expect(MESSAGING_MENU_ENTRYPOINT).toBe(CatalogueQuotesMenuApi.name);
    const own = Object.getOwnPropertyNames(CatalogueQuotesMenuApi.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(own).toEqual(["readMenuPage"]);
    expect(messagingGatewayMethods.readMenuPage.callers).toEqual(["catalogue-quotes-service"]);
  });

  it("answers UNAVAILABLE over RPC, calls no provider and logs nothing", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const logged = vi.spyOn(console, "log");
    await expect(read(photo)).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    expect(fetched).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it("uses no binding, key or database: its environment is never read", async () => {
    const touched: string[] = [];
    const watched = new Proxy(env, {
      get: (target, property, receiver) => {
        touched.push(String(property));
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const self = { env: watched } as unknown as CatalogueQuotesMenuApi;
    await expect(
      CatalogueQuotesMenuApi.prototype.readMenuPage.call(self, photo, meta),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(touched).toEqual([]);
  });

  it("refuses an input or a caller's meta that breaks the contract", async () => {
    for (const input of [{}, { ...photo, vendorId: undefined }, { ...photo, prompt: "Read it" }])
      await expect(read(input)).rejects.toMatchObject({ code: "VALIDATION_FAILED", status: 400 });
    await expect(read(photo, {})).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
