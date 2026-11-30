import { exports } from "cloudflare:workers";
import { RPC } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { createRpcClient, RpcError } from "../src";
import type { RpcStub } from "../src";

const CORRELATION = "0193a5b0-7c3e-7d2a-9f41-000000000384";
const USER = "0193a5b0-7c3e-7d2a-9f41-000000000001";
const wallet = RPC["wallet-payments-service"];

/** A real RPC stub to the probe's named entrypoint, as a service binding gives a caller. */
const probe = (exports as unknown as Record<string, unknown>)["WalletProbe"] as RpcStub;

describe("the client over a real Workers RPC stub", () => {
  it("calls the method on the binding and validates the answer", async () => {
    const client = createRpcClient(wallet, probe, {
      caller: "agent-orchestrator",
      methods: ["getBalance"],
    });
    await expect(
      client.getBalance({ userId: USER }, { correlationId: CORRELATION }),
    ).resolves.toEqual({ balanceCents: 4_250, availableCents: 4_250 });
  });

  it("reads the service's error code across RPC, without retrying a money write", async () => {
    const client = createRpcClient(wallet, probe, {
      caller: "order-booking-service",
      methods: ["hold"],
    });
    const input = {
      userId: USER,
      refType: "order",
      refId: "0193a5b0-7c3e-7d2a-9f41-000000000005",
      amountCents: 3_564,
      approvalId: "Zk3Jq8sVb2Lk9XwYt5RzPn",
      idempotencyKey: "order-D4821-hold-1",
    } as const;
    const error = await client.hold(input, { correlationId: CORRELATION }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code: "INSUFFICIENT_FUNDS", status: 402 });
  });
});
