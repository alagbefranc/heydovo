import { RPC } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createRpcClient, RpcError, RpcOutcomeUnknownError } from "../src";
import type { RpcStub } from "../src";
import { createFake, fakeError } from "../src/testing";
import { CORRELATION, noSleep, validInput, validOutput } from "./helpers";

const wallet = RPC["wallet-payments-service"];
const auth = RPC["auth-security-service"];
const orders = RPC["order-booking-service"];
const call = { correlationId: CORRELATION };
const fast = { sleep: noSleep, timeoutMs: { read: 20, write: 20 } };

/** Everything an error exposes, to check that no input value leaks into it. */
const exposed = (error: unknown): string =>
  JSON.stringify(error, Object.getOwnPropertyNames(error)) + String(error);

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("building a client", () => {
  it("refuses a method the caller may not call (the caller table)", () => {
    const fake = createFake(wallet, {});
    expect(() =>
      createRpcClient(wallet, fake.stub, { caller: "agent-orchestrator", methods: ["hold"] }),
    ).toThrow(/agent-orchestrator may not call wallet-payments-service.hold/);
    expect(() =>
      createRpcClient(wallet, fake.stub, { caller: "order-booking-service", methods: ["hold"] }),
    ).not.toThrow();
  });

  it("lets api-gateway bind web-facing methods only", () => {
    const fake = createFake(wallet, {});
    expect(() =>
      createRpcClient(wallet, fake.stub, { caller: "api-gateway", methods: ["createTopUpLink"] }),
    ).not.toThrow();
    expect(() =>
      createRpcClient(wallet, fake.stub, { caller: "api-gateway", methods: ["capture"] }),
    ).toThrow();
  });
});

describe("calling", () => {
  it("sends the correlationId beside the input, never inside it", async () => {
    const fake = createFake(wallet, {
      getBalance: () => validOutput("wallet-payments-service", "getBalance") as never,
    });
    const client = createRpcClient(wallet, fake.stub, {
      caller: "agent-orchestrator",
      methods: ["getBalance"],
      ...fast,
    });
    await client.getBalance(validInput("wallet-payments-service", "getBalance") as never, call);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.correlationId).toBe(CORRELATION);
    expect(fake.calls[0]?.input).not.toHaveProperty("correlationId");
  });

  it("refuses an invalid input before it leaves, naming fields but never values", async () => {
    const fake = createFake(auth, {});
    const client = createRpcClient(auth, fake.stub, {
      caller: "api-gateway",
      methods: ["verifyPin"],
      ...fast,
    });
    const error = await caught(client.verifyPin({ token: "x", pin: "48a1-SECRET" }, call));
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe("VALIDATION_FAILED");
    expect((error as { fields?: string[] }).fields).toEqual(expect.arrayContaining(["pin"]));
    expect(exposed(error)).not.toContain("48a1-SECRET");
    expect(fake.calls).toHaveLength(0);
  });

  it("maps a service's refusal to its code and status, without retrying", async () => {
    const fake = createFake(wallet, {
      hold: () => {
        throw fakeError("INSUFFICIENT_FUNDS");
      },
    });
    const client = createRpcClient(wallet, fake.stub, {
      caller: "order-booking-service",
      methods: ["hold"],
      ...fast,
    });
    const error = await caught(
      client.hold(validInput("wallet-payments-service", "hold") as never, call),
    );
    expect(error).toMatchObject({
      code: "INSUFFICIENT_FUNDS",
      status: 402,
      methodId: "wallet-payments-service.hold",
    });
    expect(fake.calls).toHaveLength(1);
  });

  it("retries a read that times out, then answers", async () => {
    const fake = createFake(wallet, {
      getBalance: () => validOutput("wallet-payments-service", "getBalance") as never,
    });
    fake.failNext("getBalance", "timeout");
    const client = createRpcClient(wallet, fake.stub, {
      caller: "agent-orchestrator",
      methods: ["getBalance"],
      ...fast,
    });
    await expect(
      client.getBalance(validInput("wallet-payments-service", "getBalance") as never, call),
    ).resolves.toBeDefined();
    expect(fake.calls).toHaveLength(2);
  });

  it("reports a read that never answers as UNAVAILABLE after 3 tries", async () => {
    const stub: RpcStub = { getBalance: () => new Promise(() => undefined) };
    const client = createRpcClient(wallet, stub, {
      caller: "agent-orchestrator",
      methods: ["getBalance"],
      ...fast,
    });
    const error = await caught(
      client.getBalance(validInput("wallet-payments-service", "getBalance") as never, call),
    );
    expect(error).toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });

  it("never retries a money write by itself: a timeout is an unknown outcome with its key", async () => {
    const fake = createFake(wallet, {
      hold: () => validOutput("wallet-payments-service", "hold") as never,
    });
    fake.failNext("hold", "timeout");
    const client = createRpcClient(wallet, fake.stub, {
      caller: "order-booking-service",
      methods: ["hold"],
      ...fast,
    });
    const input = validInput("wallet-payments-service", "hold");
    const error = await caught(client.hold(input as never, call));
    expect(error).toBeInstanceOf(RpcOutcomeUnknownError);
    expect((error as RpcOutcomeUnknownError).idempotencyKey).toBe(input["idempotencyKey"]);
    expect(fake.calls).toHaveLength(1);
  });

  it("retries a money write once with the same key only when the call opts in", async () => {
    const fake = createFake(wallet, {
      hold: () => validOutput("wallet-payments-service", "hold") as never,
    });
    fake.failNext("hold", "transport");
    const client = createRpcClient(wallet, fake.stub, {
      caller: "order-booking-service",
      methods: ["hold"],
      ...fast,
    });
    const input = validInput("wallet-payments-service", "hold");
    await expect(
      client.hold(input as never, { ...call, retry: "same-key-once" }),
    ).resolves.toBeDefined();
    expect(fake.calls.map((c) => (c.input as Record<string, unknown>)["idempotencyKey"])).toEqual([
      input["idempotencyKey"],
      input["idempotencyKey"],
    ]);
  });

  it('never retries a call that says "never": a keyed write whose one try lost its connection is an unknown outcome', async () => {
    const fake = createFake(auth, {
      createSecureLink: () => validOutput("auth-security-service", "createSecureLink") as never,
    });
    fake.failNext("createSecureLink", "transport");
    const client = createRpcClient(auth, fake.stub, {
      caller: "order-booking-service",
      methods: ["createSecureLink"],
      ...fast,
    });
    const input = validInput("auth-security-service", "createSecureLink");
    const error = await caught(
      client.createSecureLink(input as never, { ...call, retry: "never" }),
    );
    expect(error).toBeInstanceOf(RpcOutcomeUnknownError);
    expect(fake.calls).toHaveLength(1);
  });

  it("retries another service's keyed write once, with the same input", async () => {
    const def = Object.values(orders).find(
      (d) => d.idempotency === "key" && d.callers.includes("agent-orchestrator"),
    );
    expect(def).toBeDefined();
    const name = def?.name ?? "";
    const fake = createFake(orders, {
      [name]: () => validOutput("order-booking-service", name),
    });
    fake.failNext(name as never, "transport");
    const client = createRpcClient(orders, fake.stub, {
      caller: "agent-orchestrator",
      methods: [name as never],
      ...fast,
    });
    const input = validInput("order-booking-service", name);
    await expect(
      (client as Record<string, (i: unknown, o: unknown) => Promise<unknown>>)[name]?.(input, call),
    ).resolves.toBeDefined();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.input).toEqual(fake.calls[1]?.input);
  });

  it("never retries a single-use token write, and its arguments never reach the error", async () => {
    const stub: RpcStub = { checkSecretExposure: () => new Promise(() => undefined) };
    let tries = 0;
    const counting: RpcStub = {
      checkSecretExposure: (input, meta) => {
        tries++;
        return stub["checkSecretExposure"]?.(input, meta);
      },
    };
    const client = createRpcClient(auth, counting, {
      caller: "messaging-gateway",
      methods: ["checkSecretExposure"],
      ...fast,
    });
    const error = await caught(
      client.checkSecretExposure({ sender: { e164: "+14165550121" }, candidates: ["4821"] }, call),
    );
    expect(error).toBeInstanceOf(RpcOutcomeUnknownError);
    expect(tries).toBe(1);
    expect(exposed(error)).not.toContain("4821");
    expect(exposed(error)).not.toContain("+14165550121");
  });

  it("keeps a write unknown when a retry after a timeout answers UNAVAILABLE", async () => {
    const fake = createFake(wallet, {
      hold: () => validOutput("wallet-payments-service", "hold") as never,
    });
    fake.failNext("hold", "answer_lost");
    fake.failNext("hold", { code: "UNAVAILABLE" });
    const client = createRpcClient(wallet, fake.stub, {
      caller: "order-booking-service",
      methods: ["hold"],
      ...fast,
    });
    const input = validInput("wallet-payments-service", "hold");
    const error = await caught(client.hold(input as never, { ...call, retry: "same-key-once" }));
    expect(error).toBeInstanceOf(RpcOutcomeUnknownError);
    expect(fake.calls).toHaveLength(2);
  });

  it("recovers a lost answer by re-sending the same command: the first answer is replayed", async () => {
    let runs = 0;
    const fake = createFake(wallet, {
      hold: () => {
        runs++;
        return validOutput("wallet-payments-service", "hold") as never;
      },
    });
    fake.failNext("hold", "answer_lost");
    const client = createRpcClient(wallet, fake.stub, {
      caller: "order-booking-service",
      methods: ["hold"],
      ...fast,
    });
    const input = validInput("wallet-payments-service", "hold");
    expect(await caught(client.hold(input as never, call))).toBeInstanceOf(RpcOutcomeUnknownError);
    await expect(client.hold(input as never, call)).resolves.toBeDefined();
    expect(runs).toBe(1);
  });

  it("reports a write whose answer breaks the contract as unknown, not failed", async () => {
    const stub: RpcStub = { hold: () => ({ holdId: "not-a-uuid" }) };
    const client = createRpcClient(wallet, stub, {
      caller: "order-booking-service",
      methods: ["hold"],
      ...fast,
    });
    const error = await caught(
      client.hold(validInput("wallet-payments-service", "hold") as never, call),
    );
    expect(error).toBeInstanceOf(RpcOutcomeUnknownError);
  });

  it("shows a misconfigured fake as such, not as an outage", async () => {
    const fake = createFake(wallet, {});
    const client = createRpcClient(wallet, fake.stub, {
      caller: "agent-orchestrator",
      methods: ["getBalance"],
      ...fast,
    });
    const error = await caught(
      client.getBalance(validInput("wallet-payments-service", "getBalance") as never, call),
    );
    expect(error).toMatchObject({ code: "FAKE_MISCONFIGURED" });
  });

  it("treats a write's INTERNAL_ERROR or undeclared code as unknown, a read's as a refusal", async () => {
    for (const code of ["INTERNAL_ERROR", "ECONNRESET"]) {
      const stub: RpcStub = {
        hold: () => {
          throw Object.assign(new Error("x"), { code, status: 500 });
        },
        getBalance: () => {
          throw Object.assign(new Error("x"), { code, status: 500 });
        },
      };
      const writes = createRpcClient(wallet, stub, {
        caller: "order-booking-service",
        methods: ["hold"],
        ...fast,
      });
      const write = await caught(
        writes.hold(validInput("wallet-payments-service", "hold") as never, call),
      );
      expect(write, code).toBeInstanceOf(RpcOutcomeUnknownError);
      const reads = createRpcClient(wallet, stub, {
        caller: "agent-orchestrator",
        methods: ["getBalance"],
        ...fast,
      });
      const read = await caught(
        reads.getBalance(validInput("wallet-payments-service", "getBalance") as never, call),
      );
      expect(read, code).toMatchObject({ code });
    }
  });

  it("refuses an answer that breaks the contract", async () => {
    const stub: RpcStub = { getBalance: () => ({ balanceCents: "lots" }) };
    const client = createRpcClient(wallet, stub, {
      caller: "agent-orchestrator",
      methods: ["getBalance"],
      ...fast,
    });
    const error = await caught(
      client.getBalance(validInput("wallet-payments-service", "getBalance") as never, call),
    );
    expect(error).toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
    expect(exposed(error)).not.toContain("lots");
  });
});
