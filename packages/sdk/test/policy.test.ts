import { ALL_METHODS, RPC } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { backoffMs, isRetryable, retryPolicy } from "../src";

const wallet = RPC["wallet-payments-service"];
const auth = RPC["auth-security-service"];

describe("retry policy", () => {
  it("reads may be tried twice more", () => {
    expect(retryPolicy(wallet.getBalance).retries).toBe(2);
  });

  it("money writes are never retried automatically, unless the call opts in to one same-key retry", () => {
    for (const def of Object.values(wallet)) {
      if (def.kind !== "write") continue;
      expect(retryPolicy(def).retries, def.id).toBe(0);
      expect(retryPolicy(def, "same-key-once").retries, def.id).toBe(
        def.idempotency === "key" ? 1 : 0,
      );
    }
  });

  it("single-use token writes and counted PIN checks are never retried, checkSecretExposure included", () => {
    expect(auth.checkSecretExposure.idempotency).toBe("token");
    // A counted PIN check (D-156 item 9): a second try would count a wrong PIN twice.
    expect(auth.verifyVaultPin.idempotency).toBe("counted");
    const unkeyed = ALL_METHODS.filter(
      (m) => m.idempotency === "token" || m.idempotency === "counted",
    );
    expect(unkeyed).toContain(auth.verifyVaultPin);
    for (const def of unkeyed) {
      expect(retryPolicy(def, "same-key-once").retries, def.id).toBe(0);
    }
    expect(retryPolicy(auth.verifyPin).retries).toBe(0);
    expect(retryPolicy(auth.verifyActionCode).retries).toBe(0);
  });

  it("other writes with an idempotency key may be retried once", () => {
    const writes = ALL_METHODS.filter(
      (def) => def.idempotency === "key" && def.service !== "wallet-payments-service",
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const def of writes) expect(retryPolicy(def).retries, def.id).toBe(1);
  });

  it('"never" gives no retry for any method (a call whose late try must not land after its answer, D-164: order-booking\'s link mints); the other choices are unchanged', () => {
    expect(retryPolicy(wallet.getBalance, "never").retries).toBe(0);
    expect(retryPolicy(auth.createSecureLink, "never").retries).toBe(0);
    expect(retryPolicy(wallet.createPaymentLink, "never").retries).toBe(0);
    for (const def of ALL_METHODS) expect(retryPolicy(def, "never").retries, def.id).toBe(0);
    expect(retryPolicy(wallet.getBalance).retries).toBe(2);
    expect(retryPolicy(wallet.getBalance, "same-key-once").retries).toBe(2);
    expect(retryPolicy(auth.createSecureLink).retries).toBe(1);
    expect(retryPolicy(auth.createSecureLink, "same-key-once").retries).toBe(1);
    expect(retryPolicy(wallet.createPaymentLink).retries).toBe(0);
    expect(retryPolicy(wallet.createPaymentLink, "same-key-once").retries).toBe(1);
  });

  it("a definite refusal is never retried, except UNAVAILABLE", () => {
    expect(isRetryable({ kind: "timeout" })).toBe(true);
    expect(isRetryable({ kind: "transport" })).toBe(true);
    expect(isRetryable({ kind: "remote", code: "UNAVAILABLE", status: 503 })).toBe(true);
    expect(isRetryable({ kind: "remote", code: "INSUFFICIENT_FUNDS", status: 402 })).toBe(false);
    expect(isRetryable({ kind: "remote", code: "PIN_INCORRECT", status: 400 })).toBe(false);
  });

  it("backs off with jitter and a ceiling", () => {
    expect(backoffMs(0, () => 0.999)).toBeLessThan(100);
    expect(backoffMs(3, () => 0.999)).toBeLessThan(800);
    expect(backoffMs(20, () => 0.999)).toBeLessThan(2_000);
    expect(backoffMs(5, () => 0)).toBe(0);
  });
});
