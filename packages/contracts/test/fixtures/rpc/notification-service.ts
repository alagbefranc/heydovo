import type { notificationMethods } from "../../../src/rpc/notification-service";
import { sample } from "../sample";
import type { RpcFixtures } from "../types";

/** A made-up, patterned hash: never a real address's. */
const addressHash = "ab".repeat(32);

export const notificationRpcFixtures: RpcFixtures<typeof notificationMethods> = {
  sendSecurityCode: {
    input: {
      valid: [
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "unfreeze",
          code: "000000",
          expiresAt: sample.later,
          locale: "fr",
          idempotencyKey: "email-code-2",
        },
      ],
      invalid: [
        {},
        // The key version that made the hash is required (D-095 item 2), 1 to 9.
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 10,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 0,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        // An address instead of its hash.
        {
          userId: sample.userId,
          addressHash: "person@example.com",
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        // Upper-case hex is not the canonical form.
        {
          userId: sample.userId,
          addressHash: "AB".repeat(32),
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "setup",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "pin_reset",
          code: "12345",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        // The address itself is never a field.
        {
          userId: sample.userId,
          addressHash,
          address: "person@example.com",
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
      ],
    },
    output: {
      valid: [{ sent: true }],
      invalid: [{}, { sent: false }],
    },
  },
};
