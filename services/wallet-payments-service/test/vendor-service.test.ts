import { vendorServiceMethods } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { payoutEmailFrom, vendorTimezoneFrom } from "../src/vendor-service";
import { VENDOR } from "./helpers";

const CORRELATION = uuidv7();
const answering = (answer: () => unknown): RpcStub => ({ getVendorTimezone: answer });

/** The read over a stub, and the lines it logs. */
function reader(stub: RpcStub | undefined) {
  const lines: string[] = [];
  const read = vendorTimezoneFrom(stub, (correlationId) =>
    createLogger({
      service: "wallet-payments-service",
      correlationId,
      sink: (line) => lines.push(line),
    }),
  );
  return { read: () => read(VENDOR, CORRELATION), lines };
}

/**
 * The store's zone from vendor-service through the sdk client, against the sdk's typed fake. The
 * real Worker answers it in the integration run (test/integration/vendor-reads.test.ts).
 */
describe("the store's timezone, from vendor-service's WalletApi", () => {
  it("asks for that vendor and answers its zone", async () => {
    const fake = createFake(vendorServiceMethods, {
      getVendorTimezone: () => ({ timezone: "America/Halifax" }),
    });
    const { read, lines } = reader(fake.stub);
    expect(await read()).toBe("America/Halifax");
    expect(fake.calls).toEqual([
      { method: "getVendorTimezone", input: { vendorId: VENDOR }, correlationId: CORRELATION },
    ]);
    expect(lines).toEqual([]);
  });

  it.each<[string, string, RpcStub | undefined]>([
    [
      "no such store, or one with no location",
      "not_found",
      createFake(vendorServiceMethods, {
        getVendorTimezone: () => {
          throw fakeError("NOT_FOUND");
        },
      }).stub,
    ],
    // Built without the binding (another service's test stack): the wallet still starts.
    ["no binding", "no_binding", undefined],
    ["an answer with no zone", "bad_answer", answering(() => ({}))],
    ["an answer that is no zone", "bad_answer", answering(() => ({ timezone: "-05:00" }))],
    [
      "a broken connection",
      "no_answer",
      answering(() => {
        throw new Error("Network connection lost: +1 416 555 0100");
      }),
    ],
    [
      "vendor-service's own failure",
      "no_answer",
      answering(() => {
        throw fakeError("INTERNAL_ERROR");
      }),
    ],
    [
      "vendor-service's database away",
      "no_answer",
      answering(() => {
        throw fakeError("UNAVAILABLE");
      }),
    ],
  ])("%s: UNAVAILABLE, never a zone of our own; the log says %s", async (_, reason, stub) => {
    const { read, lines } = reader(stub);
    await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    // One fixed word, with nothing of the error itself.
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      {
        level: "warn",
        message: "vendor_timezone_unavailable",
        reason,
        service: "wallet-payments-service",
        correlationId: CORRELATION,
        time: expect.any(String) as string,
      },
    ]);
  });

  it("a vendor-service that hangs is given up on after 1.5 seconds, asked once: the page's own retry is enough", async () => {
    let asked = 0;
    const { read, lines } = reader(
      answering(() => {
        asked += 1;
        return new Promise(() => undefined);
      }),
    );
    const started = Date.now();
    await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(asked).toBe(1);
    expect(lines.map((l) => (JSON.parse(l) as { reason: string }).reason)).toEqual(["timeout"]);
  });

  it("a failure is not asked again either", async () => {
    let asked = 0;
    const { read } = reader(
      answering(() => {
        asked += 1;
        throw fakeError("UNAVAILABLE");
      }),
    );
    await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(asked).toBe(1);
  });
});

/**
 * The owner's confirmed email for a new payout account, the same way (D-248). vendor-service's real
 * Worker and Supabase Auth answer it in test/integration/connect-link.test.ts.
 */
describe("the store owner's email for Stripe, from vendor-service's WalletApi (D-248)", () => {
  const OWNER = "owner@example.com";
  function contact(stub: RpcStub | undefined) {
    const lines: string[] = [];
    const read = payoutEmailFrom(stub, (correlationId) =>
      createLogger({
        service: "wallet-payments-service",
        correlationId,
        sink: (line) => lines.push(line),
      }),
    );
    return { read: () => read(VENDOR, CORRELATION), lines };
  }
  const answers = (answer: () => unknown): RpcStub => ({ getPayoutContact: answer });
  const refuses = (code: Parameters<typeof fakeError>[0]) =>
    createFake(vendorServiceMethods, {
      getPayoutContact: () => {
        throw fakeError(code);
      },
    }).stub;

  it("asks for that vendor and answers its owner's email, writing none of it in the log", async () => {
    const fake = createFake(vendorServiceMethods, { getPayoutContact: () => ({ email: OWNER }) });
    const { read, lines } = contact(fake.stub);
    expect(await read()).toBe(OWNER);
    expect(fake.calls).toEqual([
      { method: "getPayoutContact", input: { vendorId: VENDOR }, correlationId: CORRELATION },
    ]);
    expect(lines).toEqual([]);
  });

  it.each<[string, string, string, RpcStub | undefined]>([
    ["no confirmed email, or no such store", "not_found", "UNAVAILABLE", refuses("NOT_FOUND")],
    // The session said otherwise: vendor-service has the store's status as it is now.
    ["a store rejected or closed since", "forbidden", "FORBIDDEN", refuses("FORBIDDEN")],
    ["vendor-service without its key", "no_answer", "UNAVAILABLE", refuses("UNAVAILABLE")],
    ["vendor-service's own failure", "no_answer", "UNAVAILABLE", refuses("INTERNAL_ERROR")],
    ["no binding", "no_binding", "UNAVAILABLE", undefined],
    [
      "a broken connection",
      "no_answer",
      "UNAVAILABLE",
      answers(() => {
        throw new Error(`Network connection lost: ${OWNER}`);
      }),
    ],
    ["no email in the answer", "bad_answer", "UNAVAILABLE", answers(() => ({}))],
    [
      "two emails in one",
      "bad_answer",
      "UNAVAILABLE",
      answers(() => ({ email: `${OWNER}, ${OWNER}` })),
    ],
  ])("%s: the log says %s, the caller gets %s", async (_, reason, code, stub) => {
    const { read, lines } = contact(stub);
    await expect(read()).rejects.toMatchObject({ code });
    // One fixed word, with nothing of the error or the answer itself.
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      {
        level: "warn",
        message: "payout_contact_unavailable",
        reason,
        service: "wallet-payments-service",
        correlationId: CORRELATION,
        time: expect.any(String) as string,
      },
    ]);
  });

  it("no answer in 1.5 seconds: given up on, asked once", async () => {
    let asked = 0;
    const { read, lines } = contact(
      answers(() => {
        asked += 1;
        return new Promise(() => undefined);
      }),
    );
    const started = Date.now();
    await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(asked).toBe(1);
    expect(lines.map((l) => (JSON.parse(l) as { reason: string }).reason)).toEqual(["timeout"]);
  });

  it("a failure is not asked again", async () => {
    let asked = 0;
    const { read } = contact(
      answers(() => {
        asked += 1;
        throw fakeError("UNAVAILABLE");
      }),
    );
    await expect(read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(asked).toBe(1);
  });
});
