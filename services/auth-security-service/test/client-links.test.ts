import { AUTH_MCP_ENTRYPOINT, authSecurityMethods } from "@heydovo/contracts";
import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";
import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import * as entry from "../src/index";
import { meta, testDeps } from "./helpers";

/**
 * Meta Muse's link methods (docs/ALGORITHMS.md §24) are in the contract and not built: each answers
 * UNAVAILABLE, reads and writes nothing, and no Worker can reach one.
 */

const NOT_BUILT = [
  "startClientLink",
  "redeemClientLink",
  "getClientAccess",
  "endClientLink",
] as const;

/** The handlers over dependencies that note each one a call reaches for. */
async function watched() {
  const used = new Set<string>();
  const deps = await testDeps();
  const handlers = createHandlers(
    new Proxy(deps, {
      get(of, name) {
        used.add(String(name));
        return Reflect.get(of, name) as unknown;
      },
    }),
  );
  used.clear();
  return { handlers, used, logs: deps.logs };
}

describe("Meta Muse's link methods before their step", () => {
  for (const name of NOT_BUILT) {
    const examples = RPC_FIXTURES["auth-security-service"]?.[name]?.input;

    it(`${name}: a valid call is UNAVAILABLE and reaches nothing but the log`, async () => {
      const { handlers, used, logs } = await watched();
      expect(examples?.valid.length).toBeGreaterThan(0);
      for (const input of examples?.valid ?? [])
        await expect(handlers[name](input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect([...used]).toEqual(["logger"]);
      // The method and the code only: never the phone, the result or the browser's hash.
      const [valid] = examples?.valid ?? [];
      for (const value of Object.values(valid as object))
        if (typeof value === "string" && value.length > 8)
          expect(logs.join("\n")).not.toContain(value);
    });

    it(`${name}: a call that breaks the contract is VALIDATION_FAILED`, async () => {
      const { handlers, used } = await watched();
      for (const input of examples?.invalid ?? [])
        await expect(handlers[name](input, meta())).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
        });
      await expect(handlers[name](examples?.valid[0], {})).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
      expect([...used]).toEqual(["logger"]);
    });
  }

  it("getSpendAllowance refuses a linked client until its cap is counted", async () => {
    const { handlers, used } = await watched();
    const [plain, linked] = RPC_FIXTURES["auth-security-service"]?.["getSpendAllowance"]?.input
      .valid as [object, object];
    expect(linked).toHaveProperty("clientId");
    await expect(handlers.getSpendAllowance(linked, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect([...used]).toEqual(["logger"]);
    // The same person without a client is looked up as before.
    await expect(handlers.getSpendAllowance(plain, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("are on no entrypoint, and the connector's own does not exist yet", () => {
    expect(entry).not.toHaveProperty(AUTH_MCP_ENTRYPOINT.name);
    const classes = Object.values(entry).filter((e) => typeof e === "function");
    expect(classes.length).toBeGreaterThan(5);
    for (const name of NOT_BUILT) {
      expect(authSecurityMethods[name].callers).toEqual(["mcp-connector-service"]);
      for (const cls of classes) expect(name in (cls.prototype as object), name).toBe(false);
    }
  });
});
