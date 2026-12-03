import { RPC } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createFake, fakeError } from "../src/testing";
import { CORRELATION, validInput, validOutput } from "./helpers";

const wallet = RPC["wallet-payments-service"];
const meta = { correlationId: CORRELATION };

async function caught(promise: unknown): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("fakes", () => {
  it("replay the first answer for the same idempotency key and input", async () => {
    let runs = 0;
    const fake = createFake(wallet, {
      hold: () => {
        runs++;
        return validOutput("wallet-payments-service", "hold") as never;
      },
    });
    const input = validInput("wallet-payments-service", "hold");
    const first = await fake.stub["hold"]?.(input, meta);
    const second = await fake.stub["hold"]?.(structuredClone(input), meta);
    expect(second).toEqual(first);
    expect(runs).toBe(1);
  });

  it("never replay a transient failure: a retry with the same key runs again", async () => {
    let runs = 0;
    const fake = createFake(wallet, {
      hold: () => {
        runs++;
        if (runs === 1) throw fakeError("UNAVAILABLE");
        return validOutput("wallet-payments-service", "hold") as never;
      },
    });
    const input = validInput("wallet-payments-service", "hold");
    expect(await caught(fake.stub["hold"]?.(input, meta))).toMatchObject({ code: "UNAVAILABLE" });
    await expect(fake.stub["hold"]?.(structuredClone(input), meta)).resolves.toBeDefined();
    expect(runs).toBe(2);
  });

  it("refuse the same key with a different input (IDEMPOTENCY_KEY_REUSED)", async () => {
    const fake = createFake(wallet, {
      hold: () => validOutput("wallet-payments-service", "hold") as never,
    });
    const input = validInput("wallet-payments-service", "hold");
    await fake.stub["hold"]?.(input, meta);
    const changed = { ...input, amountCents: (input["amountCents"] as number) + 1 };
    expect(await caught(fake.stub["hold"]?.(changed, meta))).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      status: 409,
    });
  });

  it("only throw codes the method declares, or codes any service may return", async () => {
    const declared = createFake(wallet, {
      hold: () => {
        throw fakeError("INSUFFICIENT_FUNDS");
      },
    });
    expect(
      await caught(declared.stub["hold"]?.(validInput("wallet-payments-service", "hold"), meta)),
    ).toMatchObject({ code: "INSUFFICIENT_FUNDS" });

    const any = createFake(wallet, {
      hold: () => {
        throw fakeError("UNAVAILABLE");
      },
    });
    expect(
      await caught(any.stub["hold"]?.(validInput("wallet-payments-service", "hold"), meta)),
    ).toMatchObject({ code: "UNAVAILABLE" });

    const undeclared = createFake(wallet, {
      hold: () => {
        throw fakeError("PIN_LOCKED");
      },
    });
    expect(
      String(
        await caught(
          undeclared.stub["hold"]?.(validInput("wallet-payments-service", "hold"), meta),
        ),
      ),
    ).toMatch(/does not declare/);
  });

  it("throw errors shaped like Workers RPC: name, message, code and status only", async () => {
    const fake = createFake(wallet, {
      hold: () => {
        throw fakeError("INSUFFICIENT_FUNDS");
      },
    });
    const error = (await caught(
      fake.stub["hold"]?.(validInput("wallet-payments-service", "hold"), meta),
    )) as Record<string, unknown>;
    expect(Object.keys(error).sort()).toEqual(["code", "status"]);
  });

  it("never invent data: a method with no handler throws", async () => {
    const fake = createFake(wallet, {});
    expect(
      String(
        await caught(
          fake.stub["getBalance"]?.(validInput("wallet-payments-service", "getBalance"), meta),
        ),
      ),
    ).toMatch(/No fake handler/);
  });

  it("enforce the contract on inputs, outputs and meta", async () => {
    const fake = createFake(wallet, { getBalance: () => ({ balanceCents: -1 }) as never });
    expect(await caught(fake.stub["getBalance"]?.({ userId: "me" }, meta))).toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(
      String(
        await caught(
          fake.stub["getBalance"]?.(validInput("wallet-payments-service", "getBalance"), meta),
        ),
      ),
    ).toMatch(/breaks the contract/);
    expect(
      await caught(
        fake.stub["getBalance"]?.(validInput("wallet-payments-service", "getBalance"), {
          correlationId: "x",
        }),
      ),
    ).toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("inject a failure once", async () => {
    const fake = createFake(wallet, {
      getBalance: () => validOutput("wallet-payments-service", "getBalance") as never,
    });
    fake.failNext("getBalance", { code: "RATE_LIMITED" });
    const input = validInput("wallet-payments-service", "getBalance");
    expect(await caught(fake.stub["getBalance"]?.(input, meta))).toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
    });
    await expect(Promise.resolve(fake.stub["getBalance"]?.(input, meta))).resolves.toBeDefined();
  });
});
