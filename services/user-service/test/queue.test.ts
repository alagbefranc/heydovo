import { authSecurityEvents, privacyEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { consume, notActedOn, onItsQueue } from "../src/events";
import { createLogger } from "../src/lib/logger";
import { uuidv7 } from "../src/lib/ids";
import { key, must, pendingUser, setup } from "./helpers";

const inbox = "heydovo-staging-user-service";
const auth = `${inbox}-from-auth-security`;
const wallet = `${inbox}-from-wallet`;

/** D-058: what only auth-security may publish is taken only from its private lane. */
describe("onItsQueue", () => {
  const on = (queue: string, type: string) => onItsQueue(queue, { type });

  it("auth-security's events only on its own lane", () => {
    for (const type of [
      "auth.phone_verified",
      "pin.set",
      "security.block_set",
      "security.block_lifted",
    ]) {
      expect([on(auth, type), on(inbox, type), on(wallet, type)]).toEqual([true, false, false]);
    }
  });

  it("everything else only on the inbox, never on a lane", () => {
    expect([
      on(inbox, "privacy.erasure_completed"),
      on(auth, "privacy.erasure_completed"),
      on(wallet, "privacy.erasure_completed"),
    ]).toEqual([true, false, false]);
    expect(onItsQueue(inbox, null)).toBe(true);
    expect(on(inbox, "constructor")).toBe(true);
  });
});

describe("notActedOn", () => {
  it("drops what the contracts send this service but it does not act on, and nothing else", () => {
    for (const type of ["pin.reset", "messaging.opted_in", "wallet.closed"]) {
      expect(notActedOn({ type })).toBe(type);
    }
    for (const body of [
      { type: "auth.phone_verified" },
      { type: "pin.set" },
      { type: "order.confirmed" },
      { type: "constructor" },
      { type: 3 },
      null,
    ]) {
      expect(notActedOn(body)).toBeUndefined();
    }
  });
});

/** The queue consumer (src/index.ts `queue`) over the in-memory store. */
describe("consume", () => {
  interface Seen {
    acked: number;
    retried: number;
  }
  const message = (body: unknown) => {
    const seen: Seen = { acked: 0, retried: 0 };
    return {
      seen,
      message: {
        body,
        attempts: 1,
        ack: () => {
          seen.acked++;
        },
        retry: () => {
          seen.retried++;
        },
      },
    };
  };
  const envelope = <Type extends string, Data extends z.ZodType>(
    t: ReturnType<typeof setup>,
    def: EventDef<Type, Data>,
    data: z.input<Data>,
  ) =>
    JSON.parse(
      JSON.stringify(
        buildEnvelope(
          def,
          { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
          t.deps.now,
        ),
      ),
    ) as unknown;
  const run = async (t: ReturnType<typeof setup>, queue: string, bodies: unknown[]) => {
    const all = bodies.map(message);
    await consume(
      queue,
      all.map((m) => m.message),
      (body) => t.h.handleEvent(body),
      createLogger({ service: "user-service", correlationId: uuidv7(), sink: () => undefined }),
    );
    return all.map((m) => m.seen);
  };
  const PHONE = "+12045550142";
  const user = (t: ReturnType<typeof setup>, id: string) =>
    must(t.memory.state.users.find((u) => u.id === id));

  it("on the auth-security lane, auth.phone_verified and pin.set are applied and acked", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    const seen = await run(t, auth, [
      envelope(t, authSecurityEvents["auth.phone_verified"], { userId: id, phoneE164: PHONE }),
      envelope(t, authSecurityEvents["pin.set"], { userId: id }),
    ]);
    expect(seen).toEqual([
      { acked: 1, retried: 0 },
      { acked: 1, retried: 0 },
    ]);
    expect(user(t, id).phoneVerifiedAt).toBeDefined();
    expect(user(t, id).pinSetAt).toBeDefined();
  });

  it("on the ordinary inbox they are refused: retried (then dead-lettered), nothing changes", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    const seen = await run(t, inbox, [
      envelope(t, authSecurityEvents["auth.phone_verified"], { userId: id, phoneE164: PHONE }),
      envelope(t, authSecurityEvents["pin.set"], { userId: id }),
    ]);
    expect(seen).toEqual([
      { acked: 0, retried: 1 },
      { acked: 0, retried: 1 },
    ]);
    expect(user(t, id).phoneVerifiedAt).toBeUndefined();
    expect(user(t, id).pinSetAt).toBeUndefined();
  });

  it("a duplicate is applied once and acked both times", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    const body = envelope(t, authSecurityEvents["security.block_set"], {
      subjectType: "user",
      subjectId: id,
      kind: "frozen",
    });
    const seen = await run(t, auth, [body, body]);
    expect(seen.every((s) => s.acked === 1 && s.retried === 0)).toBe(true);
    expect(user(t, id).frozenCount).toBe(1);
  });

  it("a contract event it does not act on is acked on any queue", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    const reset = envelope(t, authSecurityEvents["pin.reset"], { userId: id });
    expect(await run(t, auth, [reset])).toEqual([{ acked: 1, retried: 0 }]);
    expect(await run(t, inbox, [reset])).toEqual([{ acked: 1, retried: 0 }]);
  });

  it("a malformed or unknown message is retried, and the rest of the batch still runs", async () => {
    const t = setup();
    const id = await pendingUser(t, PHONE);
    const seen = await run(t, inbox, [
      { type: "privacy.erasure_completed", data: {} },
      { type: "nope" },
      "not an event",
      envelope(t, privacyEvents["privacy.erasure_completed"], {
        userId: id,
        service: "order-booking-service",
      }),
    ]);
    expect(seen.map((s) => [s.acked, s.retried])).toEqual([
      [0, 1],
      [0, 1],
      [0, 1],
      [1, 0],
    ]);
  });
});
