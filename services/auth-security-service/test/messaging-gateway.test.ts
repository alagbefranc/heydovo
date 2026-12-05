import { messagingGatewayMethods } from "@heydovo/contracts";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { otpSenderFrom } from "../src/messaging-gateway";
import { OtpNotSent } from "../src/otp";

/**
 * messaging-gateway's `sendOneTimeCode` (D-142 item 1) through the sdk client, against the sdk's
 * typed fake: inputs and outputs are parsed with packages/contracts, so a drift fails here. Only
 * `{status: "sent"}` counts as sent; anything else throws, so startOtp ends the challenge.
 */
const CODE = "482913";
const message = (idempotencyKey = uuidv7()) => ({
  toE164: "+14165550123",
  code: CODE,
  purpose: "setup" as const,
  locale: "fr" as const,
  idempotencyKey,
});

describe("otpSenderFrom: the code goes to messaging-gateway, sent only on `sent`", () => {
  it("is ready, and sends the number, code, purpose, language and key with the correlation id", async () => {
    const fake = createFake(messagingGatewayMethods, {
      sendOneTimeCode: () => ({ status: "sent" as const }),
    });
    const sender = otpSenderFrom(fake.stub);
    expect(sender.ready).toBe(true);
    const correlationId = uuidv7();
    const m = message();
    await sender.send(m, correlationId);
    expect(fake.calls).toEqual([
      {
        method: "sendOneTimeCode",
        input: {
          phoneE164: m.toE164,
          code: CODE,
          purpose: "setup",
          locale: "fr",
          idempotencyKey: m.idempotencyKey,
        },
        correlationId,
      },
    ]);
  });

  it("throws on every refusal, `send_unknown` included", async () => {
    const reasons = [
      "provider_unavailable",
      "send_unknown",
      "opted_out",
      "provider_refused",
      "in_flight",
      "not_sent",
    ] as const;
    for (const reason of reasons) {
      const fake = createFake(messagingGatewayMethods, {
        sendOneTimeCode: () => ({ status: "refused" as const, reason }),
      });
      await expect(otpSenderFrom(fake.stub).send(message(), uuidv7()), reason).rejects.toEqual(
        new OtpNotSent(reason),
      );
    }
  });

  it("throws on an error, and on a reply that never arrives; the code is in no error", async () => {
    const fake = createFake(messagingGatewayMethods, {
      sendOneTimeCode: () => Promise.reject(fakeError("UNAVAILABLE")),
    });
    const refused: unknown = await otpSenderFrom(fake.stub)
      .send(message(), uuidv7())
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Error);

    const silent = createFake(messagingGatewayMethods, {
      sendOneTimeCode: () => ({ status: "sent" as const }),
    });
    // The first try's answer is lost and the same-key retry hangs: no answer ever arrives.
    silent.failNext("sendOneTimeCode", "answer_lost");
    silent.failNext("sendOneTimeCode", "timeout");
    const lost: unknown = await otpSenderFrom(silent.stub, 20)
      .send(message(), uuidv7())
      .catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(Error);

    for (const error of [refused, lost]) {
      expect(JSON.stringify(error)).not.toContain(CODE);
      expect(String(error)).not.toContain(CODE);
      expect((error as Error).stack ?? "").not.toContain(CODE);
    }
  });

  it("never sends a message off the contract", async () => {
    const fake = createFake(messagingGatewayMethods, {
      sendOneTimeCode: () => ({ status: "sent" as const }),
    });
    const sender = otpSenderFrom(fake.stub);
    await expect(sender.send({ ...message(), code: "12345" }, uuidv7())).rejects.toThrow();
    await expect(sender.send({ ...message(), toE164: "4165550123" }, uuidv7())).rejects.toThrow();
    expect(fake.calls).toEqual([]);
  });
});
