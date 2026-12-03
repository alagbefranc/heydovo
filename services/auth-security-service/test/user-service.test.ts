import { userServiceMethods } from "@heydovo/contracts";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { emailAddressesFrom } from "../src/user-service";

/**
 * user-service's private `saveEmailAddress` (D-095 item 1) through the sdk client, against the
 * sdk's typed fake: every message is parsed with packages/contracts, so a drift from the contract
 * fails here. user-service is not built yet (its own step).
 */
describe("emailAddressesFrom: the address goes to user-service, never kept here", () => {
  it("sends the address, the person and the key with the correlation id", async () => {
    const fake = createFake(userServiceMethods, {
      saveEmailAddress: () => ({ saved: true as const }),
    });
    const userId = uuidv7();
    const correlationId = uuidv7();
    const pendingId = uuidv7();
    await emailAddressesFrom(fake.stub).save(
      { userId, pendingId, email: "person@example.com", idempotencyKey: "email-save:1" },
      correlationId,
    );
    expect(fake.calls).toEqual([
      {
        method: "saveEmailAddress",
        input: { userId, pendingId, email: "person@example.com", idempotencyKey: "email-save:1" },
        correlationId,
      },
    ]);
  });

  it("throws on a refusal, and never sends an address off the contract", async () => {
    const fake = createFake(userServiceMethods, {
      saveEmailAddress: () => Promise.reject(fakeError("NOT_FOUND")),
    });
    const addresses = emailAddressesFrom(fake.stub);
    const message = {
      userId: uuidv7(),
      pendingId: uuidv7(),
      email: "person@example.com",
      idempotencyKey: "email-save:2",
    };
    await expect(addresses.save(message, uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
    const before = fake.calls.length;
    for (const email of ["not an address", "<person@example.com>", "a@b.ca,c@d.ca"]) {
      await expect(addresses.save({ ...message, email }, uuidv7())).rejects.toMatchObject({
        name: "RpcError",
        code: "VALIDATION_FAILED",
      });
    }
    expect(fake.calls).toHaveLength(before);
  });

  it("a refusal never carries the address", async () => {
    const fake = createFake(userServiceMethods, {
      saveEmailAddress: () => Promise.reject(fakeError("NOT_FOUND")),
    });
    const error: unknown = await emailAddressesFrom(fake.stub)
      .save(
        {
          userId: uuidv7(),
          pendingId: uuidv7(),
          email: "secret.person@example.com",
          idempotencyKey: "email-save:3",
        },
        uuidv7(),
      )
      .catch((e: unknown) => e);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toContain(
      "secret.person",
    );
  });

  it("confirm swaps the pending address in by its id (D-096 item 7); a refusal throws", async () => {
    const fake = createFake(userServiceMethods, {
      confirmEmailAddress: () => ({ confirmed: true as const }),
    });
    const userId = uuidv7();
    const pendingId = uuidv7();
    const correlationId = uuidv7();
    await emailAddressesFrom(fake.stub).confirm(
      { userId, pendingId, idempotencyKey: "email-confirm:1" },
      correlationId,
    );
    expect(fake.calls).toEqual([
      {
        method: "confirmEmailAddress",
        input: { userId, pendingId, idempotencyKey: "email-confirm:1" },
        correlationId,
      },
    ]);
    fake.failNext("confirmEmailAddress", { code: "NOT_FOUND" });
    await expect(
      emailAddressesFrom(fake.stub).confirm(
        { userId, pendingId, idempotencyKey: "email-confirm:2" },
        correlationId,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
