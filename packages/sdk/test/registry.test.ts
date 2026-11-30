import { ALL_METHODS, RPC } from "@heydovo/contracts";
import type { MethodDef, ServiceName } from "@heydovo/contracts";
import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";
import { describe, expect, it } from "vitest";

import { createRpcClient, mayCall, RpcError } from "../src";
import { createFake } from "../src/testing";
import { CORRELATION, noSleep } from "./helpers";

/** A caller allowed to call this method: its first listed caller, or api-gateway for web routes. */
const callerOf = (def: MethodDef): ServiceName => def.callers[0] ?? "api-gateway";

type Call = (input: unknown, options: { correlationId: string }) => Promise<unknown>;

describe("every contract method works through a client and a fake", () => {
  it("covers the whole registry", () => {
    expect(ALL_METHODS.length).toBeGreaterThan(100);
    for (const def of ALL_METHODS) expect(mayCall(callerOf(def), def), def.id).toBe(true);
  });

  for (const def of ALL_METHODS) {
    it(def.id, async () => {
      const examples = RPC_FIXTURES[def.service]?.[def.name];
      expect(examples, `${def.id} has fixtures`).toBeDefined();
      if (examples === undefined) return;
      const methods = RPC[def.service as keyof typeof RPC] as Record<string, MethodDef>;
      const output = examples.output.valid[0];
      const fake = createFake(methods, { [def.name]: () => structuredClone(output) });
      const client = createRpcClient(methods, fake.stub, {
        caller: callerOf(def),
        methods: [def.name],
        sleep: noSleep,
      }) as Record<string, Call>;
      const call = client[def.name];
      if (call === undefined) throw new Error(`no client method for ${def.id}`);

      await expect(call(examples.input.valid[0], { correlationId: CORRELATION })).resolves.toEqual(
        def.output.parse(output),
      );
      for (const invalid of examples.input.invalid) {
        await expect(call(invalid, { correlationId: CORRELATION })).rejects.toBeInstanceOf(
          RpcError,
        );
      }
      // Invalid inputs never leave the caller.
      expect(fake.calls).toHaveLength(1);
    });
  }
});
