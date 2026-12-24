import { authSecurityEvents, privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { collectExport, ERASING_SERVICES } from "../src/privacy";
import { ADDRESS, DAY, key, meta, must, pendingUser, setup } from "./helpers";
import type { Tx } from "../src/store";

async function richUser(t: ReturnType<typeof setup>) {
  const id = await pendingUser(t);
  await t.h.updateProfile({ userId: id, firstName: "Ada", idempotencyKey: key() }, meta());
  await t.h.addAddress({ userId: id, address: ADDRESS, idempotencyKey: key() }, meta());
  await t.h.recordConsent(
    {
      userId: id,
      kind: "terms",
      granted: true,
      version: "2026-11-01",
      method: "web",
      idempotencyKey: key(),
    },
    meta(),
  );
  const pendingId = uuidv7();
  await t.h.saveEmailAddress(
    { userId: id, pendingId, email: "ada@example.com", idempotencyKey: key() },
    meta(),
  );
  return id;
}

const close = (t: ReturnType<typeof setup>, userId: string, extra: Record<string, unknown> = {}) =>
  t.h.closeAccount({ userId, mode: "delete", idempotencyKey: key(), ...extra }, meta()) as Promise<{
    closedAt: string;
    erasureDueAt: string;
    refundedCents: number;
  }>;

describe("exportData (Law 25 access and portability)", () => {
  it("opens one request due in 30 days; a second while open is CONFLICT", async () => {
    const t = setup();
    const id = await richUser(t);
    const out = (await t.h.exportData(
      { userId: id, kind: "access", idempotencyKey: key() },
      meta(),
    )) as { dueAt: string; status: string };
    expect(out.status).toBe("open");
    expect(Date.parse(out.dueAt) - t.deps.now()).toBe(30 * DAY);
    await expect(
      t.h.exportData({ userId: id, kind: "access", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      t.h.exportData({ userId: id, kind: "portability", idempotencyKey: key() }, meta()),
    ).resolves.toMatchObject({ kind: "portability" });
  });

  it("collects everything this service holds about the person", async () => {
    const t = setup();
    const id = await richUser(t);
    t.memory.state.bsuids.push({ bsuid: "CA.bsuid-x", userId: id });
    const out = await collectExport(t.deps, id);
    // The BSUIDs and the security emails are system-only tables (RLS, pgTAP 19).
    expect(t.memory.actors.at(-1)).toEqual({ kind: "system" });
    expect(out.whatsappIds).toEqual(["CA.bsuid-x"]);
    expect(out.profile).toMatchObject({ userId: id, firstName: "Ada", phoneE164: "+12045550142" });
    expect(out.addresses).toHaveLength(1);
    expect(out.consents).toHaveLength(1);
    expect(out.securityEmails.map((e) => e.email)).toEqual(["ada@example.com"]);
    expect(Object.keys(out).sort()).toEqual([
      "addresses",
      "consents",
      "onboarding",
      "privacyRequests",
      "profile",
      "securityEmails",
      "whatsappIds",
    ]);
  });

  it("past its due date: one overdue review item, then a new request of that kind is allowed", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await t.h.exportData({ userId: id, kind: "access", idempotencyKey: key() }, meta());
    t.advance(29 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toHaveLength(0);
    t.advance(2 * DAY);
    await t.h.runDaily(uuidv7());
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toEqual([
      { userId: id, requestId: t.memory.state.requests[0]?.id, missing: ["user-service"] },
    ]);
    await expect(
      t.h.exportData({ userId: id, kind: "access", idempotencyKey: key() }, meta()),
    ).resolves.toMatchObject({ status: "open" });
  });
});

describe("closeAccount and erasure (docs/ALGORITHMS.md §22)", () => {
  it("anonymises, keeps the tombstone and the consents, erases its own part, emits user.closed", async () => {
    const t = setup();
    const id = await richUser(t);
    await t.h.updateProfile({ userId: id, language: "fr", idempotencyKey: key() }, meta());
    await t.deliver(authSecurityEvents["pin.set"], { userId: id });
    const out = await close(t, id);
    expect(out).toMatchObject({ refundedCents: 0, remainderCents: 0 });
    expect(Date.parse(out.erasureDueAt) - Date.parse(out.closedAt)).toBe(30 * DAY);
    const [row] = t.memory.state.users;
    expect(row).toMatchObject({ id, status: "closed", closeMode: "delete" });
    // The tombstone keeps the id and the closing (§22), and only what the schema requires.
    expect(
      Object.entries(must(row))
        .filter(([, value]) => value !== undefined)
        .map(([name]) => name)
        .sort(),
    ).toEqual([
      "closeMode",
      "closedAt",
      "createdAt",
      "frozenCount",
      "id",
      "language",
      "onboardingData",
      "onboardingStep",
      "onboardingUpdatedAt",
      "status",
    ]);
    expect(row).toMatchObject({ language: "en", onboardingStep: "NEW", onboardingData: {} });
    expect(t.memory.state.addresses).toHaveLength(0);
    expect(t.memory.state.emails).toHaveLength(0);
    expect(t.memory.state.consents).toHaveLength(1);
    // No kept answer to a keyed write holds the person's data (createPending's held the phone).
    expect(JSON.stringify([...t.memory.state.keyed.values()])).not.toMatch(
      /5550142|Ada|Main St|example\.com/,
    );
    expect(t.events("user.closed").map((e) => e.data)).toEqual([
      { userId: id, mode: "delete", closedAt: out.closedAt, erasureDueAt: out.erasureDueAt },
    ]);
    expect(JSON.stringify(t.lines)).not.toMatch(/Ada|5550142|example\.com|Main St/);
    await expect(t.h.getById({ userId: id }, meta())).resolves.toMatchObject({ status: "closed" });
    await expect(t.h.getByPhone({ phoneE164: "+12045550142" }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(close(t, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a retry with the same key answers the same after erasure", async () => {
    const t = setup();
    const id = await pendingUser(t);
    const k = key();
    const a = await t.h.closeAccount({ userId: id, mode: "delete", idempotencyKey: k }, meta());
    await expect(
      t.h.closeAccount({ userId: id, mode: "delete", idempotencyKey: k }, meta()),
    ).resolves.toEqual(a);
  });

  it("refuses with open orders, or approvals the wallet would redeem; fails closed if unsure", async () => {
    const t = setup();
    const id = await pendingUser(t);
    t.control.openOrders = true;
    await expect(close(t, id)).rejects.toMatchObject({ code: "OPEN_ORDERS" });
    t.control.openOrders = false;
    await expect(close(t, id, { approvalIds: ["AAAAAAAAAAAAAAAAAAAAAA"] })).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
    t.deps.openOrders = { hasOpen: () => Promise.reject(new Error("down")) };
    await expect(close(t, id)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.users[0]?.status).toBe("pending");
    await expect(close(t, uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("completes when every service in §22's table has answered", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await close(t, id);
    expect(ERASING_SERVICES).toEqual(
      [...userServiceEvents["user.closed"].consumers, "user-service"].sort(),
    );
    const others = ERASING_SERVICES.filter((s) => s !== "user-service");
    for (const service of others.slice(0, -1)) {
      await t.deliver(privacyEvents["privacy.erasure_completed"], { userId: id, service });
    }
    expect(t.memory.state.requests[0]?.status).toBe("open");
    await t.deliver(privacyEvents["privacy.erasure_completed"], {
      userId: id,
      service: must(others.at(-1)),
    });
    expect(t.memory.state.requests[0]).toMatchObject({
      status: "completed",
      completedAt: new Date(t.deps.now()),
    });
  });

  it("after 7 days a missing answer opens erasure_overdue once, naming who is missing", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await close(t, id);
    t.advance(6 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toHaveLength(0);
    t.advance(2 * DAY);
    await t.h.runDaily(uuidv7());
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toHaveLength(1);
    expect(t.reviewItems[0]?.missing).toEqual(ERASING_SERVICES.filter((s) => s !== "user-service"));
  });

  it("never flags while a legal hold is open; a failing review queue is retried the next day", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await close(t, id);
    t.memory.state.holds.push({ userId: id });
    t.advance(8 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toHaveLength(0);
    must(t.memory.state.holds[0]).releasedAt = new Date(t.deps.now());
    t.control.reviewFails = true;
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow("daily job failed: overdue");
    expect(t.lines.join("\n")).toContain("erasure_overdue_unflagged");
    t.control.reviewFails = false;
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toHaveLength(1);
  });

  it("flagging overdue never undoes a completion that lands meanwhile", async () => {
    const t = setup();
    const id = await pendingUser(t);
    await close(t, id);
    t.advance(8 * DAY);
    t.deps.reviewItems = {
      async openErasureOverdue(item) {
        for (const service of item.missing) {
          await t.deliver(privacyEvents["privacy.erasure_completed"], {
            userId: id,
            service: service as (typeof ERASING_SERVICES)[number],
          });
        }
      },
    };
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.requests[0]).toMatchObject({ status: "completed" });
    expect(t.memory.state.requests[0]?.overdueFlaggedAt).toBeInstanceOf(Date);
  });

  it("held requests never crowd out the others (the daily batch is 100)", async () => {
    const t = setup();
    const at = new Date(t.deps.now() - 8 * DAY);
    for (let i = 0; i < 101; i += 1) {
      const userId = uuidv7();
      t.memory.state.requests.push({
        id: uuidv7(),
        userId,
        kind: "delete",
        status: "open",
        mode: "delete",
        createdAt: at,
        dueAt: new Date(at.getTime() + 30 * DAY),
      });
      if (i < 100) t.memory.state.holds.push({ userId });
    }
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems.map((r) => r.requestId)).toEqual([t.memory.state.requests[100]?.id]);
  });

  it("an own erasure that failed at closing is finished by the daily job", async () => {
    const t = setup();
    const id = await richUser(t);
    const realTx = t.deps.store.tx.bind(t.deps.store);
    let failErase = true;
    t.deps.store = {
      tx: (actor, work, access) =>
        realTx(
          actor,
          (tx) =>
            work(failErase ? { ...tx, eraseOwnPart: () => Promise.reject(new Error("db")) } : tx),
          access,
        ),
    };
    await close(t, id);
    expect(t.memory.state.addresses).toHaveLength(1);
    expect(t.lines.join("\n")).toContain("erase_own_failed");
    failErase = false;
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.addresses).toHaveLength(0);
  });
});

const NUMBER = "+12045550142";
const target = (t: ReturnType<typeof setup>, userId: string) =>
  t.h.getErasureTarget({ userId }, meta());
const answer = (
  t: ReturnType<typeof setup>,
  userId: string,
  service: (typeof ERASING_SERVICES)[number],
) => t.deliver(privacyEvents["privacy.erasure_completed"], { userId, service });

describe("the number messaging-gateway erases by (D-119)", () => {
  it("is held with the open delete request, and only then", async () => {
    const t = setup();
    const id = await pendingUser(t, NUMBER);
    await expect(target(t, uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A live account, with another kind of request open too: nothing to erase.
    await t.h.exportData({ userId: id, kind: "access", idempotencyKey: key() }, meta());
    await expect(target(t, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await close(t, id);
    await expect(target(t, id)).resolves.toEqual({ phoneE164: NUMBER });
    // A read: asking again answers the same.
    await expect(target(t, id)).resolves.toEqual({ phoneE164: NUMBER });
    // The person's own actor reads it, so RLS shows no other account's request.
    expect(t.memory.actors.at(-1)).toEqual({ kind: "user", userId: id });
  });

  it("is none for an account that had no number", async () => {
    const t = setup();
    const { user } = (await t.h.createPending(
      { bsuid: "CA.no-number", idempotencyKey: key() },
      meta(),
    )) as { user: { userId: string } };
    await close(t, user.userId);
    await expect(target(t, user.userId)).resolves.toEqual({});
  });

  it("is dropped once messaging-gateway has answered, however often it answers", async () => {
    const t = setup();
    const id = await pendingUser(t, NUMBER);
    await close(t, id);
    // Another service's answer leaves it: messaging-gateway still needs it.
    await answer(t, id, "order-booking-service");
    await expect(target(t, id)).resolves.toEqual({ phoneE164: NUMBER });
    const { envelope } = await answer(t, id, "messaging-gateway");
    await expect(target(t, id)).resolves.toEqual({});
    expect(t.memory.state.requests[0]?.status).toBe("open");
    expect(JSON.stringify(t.memory.state.requests)).not.toContain(NUMBER);
    // Redelivered, then sent again as another event: nothing changes.
    const before = structuredClone(t.memory.state.answers);
    await expect(t.h.handleEvent(JSON.parse(JSON.stringify(envelope)))).resolves.toBe("duplicate");
    await expect(answer(t, id, "messaging-gateway")).resolves.toMatchObject({
      outcome: "processed",
    });
    expect(t.memory.state.answers).toEqual(before);
    await expect(target(t, id)).resolves.toEqual({});
  });

  it("goes with the last answer when messaging-gateway's comes last; then NOT_FOUND", async () => {
    const t = setup();
    const id = await pendingUser(t, NUMBER);
    await close(t, id);
    for (const service of ERASING_SERVICES) {
      if (service !== "user-service" && service !== "messaging-gateway") {
        await answer(t, id, service);
      }
    }
    await expect(target(t, id)).resolves.toEqual({ phoneE164: NUMBER });
    await answer(t, id, "messaging-gateway");
    expect(t.memory.state.requests[0]?.status).toBe("completed");
    expect(JSON.stringify(t.memory.state.requests)).not.toContain(NUMBER);
    await expect(target(t, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A late repeat finds no open request and changes nothing.
    const done = structuredClone(t.memory.state.requests);
    await answer(t, id, "messaging-gateway");
    expect(t.memory.state.requests).toEqual(done);
  });

  it("goes with a later answer when an older version recorded messaging-gateway's without dropping it", async () => {
    const t = setup();
    const id = await pendingUser(t, NUMBER);
    await close(t, id);
    // What the version before 0053 leaves after a rollback: the answer kept, the number too.
    const request = must(t.memory.state.requests[0]);
    t.memory.state.answers.push({ requestId: request.id, service: "messaging-gateway" });
    await expect(target(t, id)).resolves.toEqual({ phoneE164: NUMBER });
    for (const service of ERASING_SERVICES) {
      if (service !== "user-service" && service !== "messaging-gateway") {
        await expect(answer(t, id, service)).resolves.toMatchObject({ outcome: "processed" });
      }
    }
    expect(t.memory.state.requests[0]?.status).toBe("completed");
    expect(JSON.stringify(t.memory.state.requests)).not.toContain(NUMBER);
  });

  it("never holds the number back from its next owner, whose own closing is its own", async () => {
    const t = setup();
    const first = await pendingUser(t, NUMBER);
    await close(t, first);
    const second = await pendingUser(t, NUMBER);
    expect(second).not.toBe(first);
    await expect(target(t, first)).resolves.toEqual({ phoneE164: NUMBER });
    await expect(target(t, second)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await close(t, second);
    await answer(t, first, "messaging-gateway");
    await expect(target(t, first)).resolves.toEqual({});
    await expect(target(t, second)).resolves.toEqual({ phoneE164: NUMBER });
  });

  it("is never the number of the account a WhatsApp-only one was discarded for (D-104 item 5)", async () => {
    const t = setup();
    const holder = await pendingUser(t, NUMBER);
    const { user } = (await t.h.createPending(
      { bsuid: "CA.discarded", idempotencyKey: key() },
      meta(),
    )) as { user: { userId: string } };
    await t.deliver(authSecurityEvents["auth.phone_verified"], {
      userId: user.userId,
      phoneE164: NUMBER,
      holderUserId: holder,
    });
    expect(t.events("user.closed").map((e) => (e.data as { userId: string }).userId)).toEqual([
      user.userId,
    ]);
    await expect(target(t, user.userId)).resolves.toEqual({});
  });

  it("is in no event, log, stored answer, review item or export", async () => {
    const t = setup();
    const id = await pendingUser(t, NUMBER);
    await close(t, id);
    await target(t, id);
    await answer(t, id, "order-booking-service");
    t.advance(8 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems).toHaveLength(1);
    const digits = "5550142";
    expect(JSON.stringify(t.memory.state.events)).not.toContain(digits);
    expect(JSON.stringify(t.lines)).not.toContain(digits);
    expect(JSON.stringify([...t.memory.state.keyed.values()])).not.toContain(digits);
    expect(JSON.stringify(t.reviewItems)).not.toContain(digits);
    expect(JSON.stringify(await collectExport(t.deps, id))).not.toContain(digits);
    // It outlives the daily job until messaging-gateway answers (D-119 item 1).
    await expect(target(t, id)).resolves.toEqual({ phoneE164: NUMBER });
  });
});

describe("the daily job: one person's failure never stops the rest (audit L3)", () => {
  /** The next transactions run on a Tx whose `method` fails for `failsFor`'s argument. */
  function failing<M extends keyof Tx>(
    t: ReturnType<typeof setup>,
    method: M,
    failsFor: (...args: Parameters<Tx[M]>) => boolean,
  ): { stop: () => void } {
    const realTx = t.deps.store.tx.bind(t.deps.store);
    const real = t.deps.store;
    t.deps.store = {
      tx: (actor, work, access) =>
        realTx(
          actor,
          (tx) =>
            work({
              ...tx,
              [method]: (...args: Parameters<Tx[M]>) =>
                failsFor(...args)
                  ? Promise.reject(
                      Object.assign(new Error(`row of ${NUMBER} is bad`), { code: "23514" }),
                    )
                  : (tx[method] as (...a: Parameters<Tx[M]>) => unknown)(...args),
            }),
          access,
        ),
    };
    return {
      stop: () => {
        t.deps.store = real;
      },
    };
  }

  /** Three closed accounts whose own part is not erased yet, oldest first. */
  async function threeLeftBehind(t: ReturnType<typeof setup>): Promise<string[]> {
    const ids: string[] = [];
    const closing = failing(t, "eraseOwnPart", () => true);
    for (const n of ["41", "42", "43"]) {
      const id = await pendingUser(t, `+120455501${n}`);
      await t.h.addAddress({ userId: id, address: ADDRESS, idempotencyKey: key() }, meta());
      await close(t, id);
      ids.push(id);
    }
    closing.stop();
    expect(t.memory.state.addresses).toHaveLength(3);
    t.lines.length = 0;
    return ids;
  }

  it("erases everyone else, counts the failure and still reports the run failed", async () => {
    const t = setup();
    const [first, second, third] = await threeLeftBehind(t);
    const one = failing(t, "eraseOwnPart", (userId) => userId === first);
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow(/^daily job failed: erase_own$/);
    expect(t.memory.state.addresses.map((a) => a.userId)).toEqual([first]);
    const logs = t.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "erase_own_failed",
        errorType: "Error",
        sqlState: "23514",
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "daily_job_failed",
        step: "erase_own",
        failed: 1,
      }),
    );
    // Codes and counts only: no number, no address, no user id, no error message.
    expect(t.lines.join("\n")).not.toMatch(/55501|Main St|is bad/);
    for (const id of [first, second, third]) expect(t.lines.join("\n")).not.toContain(id);
    // The next day finishes the one left, and a run after that has nothing to do.
    one.stop();
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.addresses).toEqual([]);
    const done = structuredClone({ ...t.memory.state, keyed: undefined, seen: undefined });
    await t.h.runDaily(uuidv7());
    expect({ ...t.memory.state, keyed: undefined, seen: undefined }).toEqual(done);
  });

  it("a review item, or its flag, that fails for one request leaves the others flagged", async () => {
    const t = setup();
    const ids = [];
    for (const n of ["41", "42", "43"]) {
      const id = await pendingUser(t, `+120455501${n}`);
      await close(t, id);
      ids.push(id);
    }
    const [first, second] = t.memory.state.requests.map((r) => r.id);
    t.advance(8 * DAY);
    const real = t.deps.reviewItems;
    t.deps.reviewItems = {
      openErasureOverdue: (item) =>
        item.requestId === first
          ? Promise.reject(new Error("down"))
          : real.openErasureOverdue(item),
    };
    const flag = failing(t, "flagOverdue", (requestId) => requestId === second);
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow(/^daily job failed: overdue$/);
    expect(t.memory.state.requests.map((r) => r.overdueFlaggedAt !== undefined)).toEqual([
      false,
      false,
      true,
    ]);
    expect(t.lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
      expect.objectContaining({ message: "daily_job_failed", step: "overdue", failed: 2 }),
    );
    // The next day asks again for those two alone. The one whose flag failed is the same item
    // (its request id), which the queue opens once.
    flag.stop();
    t.deps.reviewItems = real;
    await t.h.runDaily(uuidv7());
    await t.h.runDaily(uuidv7());
    expect(t.reviewItems.map((r) => r.userId)).toEqual([ids[1], ids[2], ids[0], ids[1]]);
    expect(t.memory.state.requests.every((r) => r.overdueFlaggedAt !== undefined)).toBe(true);
  });

  it("a step that fails whole stops no other step", async () => {
    const t = setup();
    const id = await richUser(t);
    await t.h.removeEmailAddress({ userId: id, idempotencyKey: key() }, meta());
    t.advance(4 * DAY);
    failing(t, "closedNotErased", () => true);
    failing(t, "overdueRequests", () => true);
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow(/^daily job failed: erase_own, overdue$/);
    expect(t.memory.state.emails).toEqual([]);
  });
});
