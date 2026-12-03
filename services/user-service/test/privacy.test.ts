import { authSecurityEvents, privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { collectExport, ERASING_SERVICES } from "../src/privacy";
import { ADDRESS, DAY, key, meta, must, pendingUser, setup } from "./helpers";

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
    await t.h.runDaily(uuidv7());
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
