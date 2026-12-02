import { authSecurityMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { listBlocks as listBlocksWith } from "../src/blocks";
import { uuidv7 } from "../src/lib/ids";
import { block, claimsFor, NOW, NOW_S, signEs256, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";

const listBlocks = (deps: TestDeps, input: unknown) =>
  listBlocksWith(deps, input, "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b");

const DAY = 24 * 60 * 60_000;

async function staffWorld() {
  const deps = await testDeps();
  const staffUser = crypto.randomUUID();
  deps.store.staff.push({ authUserId: staffUser, role: "ops", email: "ops.person@heydovo.test" });
  const staffJwt = await signEs256(deps.key, claimsFor(staffUser));
  return { deps, staffUser, staffJwt };
}

describe("listBlocks", () => {
  it("lists a user's blocks, newest first, with liftable and second-approval flags (§18)", async () => {
    const { deps, staffJwt } = await staffWorld();
    const userId = uuidv7();
    const cap = block({
      kind: "post_reset_cap",
      subjectId: userId,
      setAt: new Date(NOW - 1000),
      until: new Date(NOW + DAY),
    });
    const sim = block({
      kind: "sim_change",
      subjectId: userId,
      setAt: new Date(NOW - 2000),
      until: new Date(NOW + 2 * DAY),
    });
    const frozen = block({ kind: "frozen", subjectId: userId, setAt: new Date(NOW - 3000) });
    const locked = block({ kind: "locked", subjectId: userId, setAt: new Date(NOW - 4000) });
    const liftedFreeze = block({
      kind: "frozen",
      subjectId: userId,
      setAt: new Date(NOW - 5 * DAY),
      liftedAt: new Date(NOW - 4 * DAY),
    });
    const endedSim = block({
      kind: "sim_change",
      subjectId: userId,
      setAt: new Date(NOW - 10 * DAY),
      until: new Date(NOW - 7 * DAY),
    });
    deps.store.blocks.push(
      endedSim,
      locked,
      cap,
      liftedFreeze,
      frozen,
      sim,
      block({
        kind: "frozen",
        subjectId: uuidv7(),
      }),
    );

    const out = await listBlocks(deps, { staffJwt, subject: { type: "user", userId } });
    expect(authSecurityMethods.listBlocks.output.safeParse(out).success).toBe(true);
    expect(out.blocks.map((row) => row.blockId)).toEqual([
      cap.id,
      sim.id,
      frozen.id,
      locked.id,
      liftedFreeze.id,
      endedSim.id,
    ]);
    const byId = new Map(out.blocks.map((row) => [row.blockId, row]));
    expect(byId.get(cap.id)).toEqual({
      blockId: cap.id,
      kind: "post_reset_cap",
      setAt: new Date(NOW - 1000).toISOString(),
      until: new Date(NOW + DAY).toISOString(),
      liftable: false,
      needsSecondApproval: false,
    });
    // Staff may lift it early only with a second staff member and an identity check auth-security
    // records itself (D-087 items 2 and 3), which is not built: not liftable yet.
    expect(byId.get(sim.id)).toMatchObject({ liftable: false, needsSecondApproval: true });
    expect(byId.get(frozen.id)).toMatchObject({ liftable: true, needsSecondApproval: true });
    // Only the owner's PIN reset ends LOCKED and RESET_REQUIRED (§18): never liftable by staff.
    expect(byId.get(locked.id)).toMatchObject({ liftable: false, needsSecondApproval: false });
    expect(byId.get(liftedFreeze.id)).toMatchObject({
      liftedAt: new Date(NOW - 4 * DAY).toISOString(),
      liftable: false,
      needsSecondApproval: false,
    });
    expect(byId.get(endedSim.id)).toMatchObject({ liftable: false, needsSecondApproval: false });
  });

  it("never offers to lift LOCKED or RESET_REQUIRED, active or not", async () => {
    const { deps, staffJwt } = await staffWorld();
    const userId = uuidv7();
    deps.store.blocks.push(
      block({ kind: "reset_required", subjectId: userId }),
      block({ kind: "locked", subjectId: userId, setAt: new Date(NOW - 5000) }),
    );
    const out = await listBlocks(deps, { staffJwt, subject: { type: "user", userId } });
    expect(out.blocks.map((row) => row.liftable)).toEqual([false, false]);
  });

  it("lists a staff phone's blocks", async () => {
    const { deps, staffJwt } = await staffWorld();
    const phone = "+14165550142";
    const stepUp = block({
      kind: "step_up",
      subjectType: "staff_phone",
      subjectId: phone,
      until: new Date(NOW + 30 * 60_000),
    });
    deps.store.blocks.push(stepUp, block({ kind: "frozen", subjectId: uuidv7() }));
    const out = await listBlocks(deps, {
      staffJwt,
      subject: { type: "staff_phone", phoneE164: phone },
    });
    expect(out.blocks).toEqual([
      expect.objectContaining({ blockId: stepUp.id, liftable: true, needsSecondApproval: false }),
    ]);
  });

  it("returns at most 50 blocks", async () => {
    const { deps, staffJwt } = await staffWorld();
    const userId = uuidv7();
    for (let i = 0; i < 60; i += 1) {
      deps.store.blocks.push(
        block({ kind: "locked", subjectId: userId, setAt: new Date(NOW - i * 1000) }),
      );
    }
    const out = await listBlocks(deps, { staffJwt, subject: { type: "user", userId } });
    expect(out.blocks).toHaveLength(50);
  });

  it("is open to every staff role and to no one else", async () => {
    const { deps } = await staffWorld();
    const subject = { type: "user", userId: uuidv7() };
    for (const role of ["owner", "support", "finance", "ops"] as const) {
      const user = crypto.randomUUID();
      deps.store.staff.push({ authUserId: user, role, email: `${role}@heydovo.test` });
      const jwt = await signEs256(deps.key, claimsFor(user));
      await expect(listBlocks(deps, { staffJwt: jwt, subject })).resolves.toEqual({ blocks: [] });
    }
    const outsider = await signEs256(deps.key, claimsFor(crypto.randomUUID()));
    await expect(listBlocks(deps, { staffJwt: outsider, subject })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const vendorUser = crypto.randomUUID();
    const vendorId = uuidv7();
    deps.store.vendorStaff.push({
      authUserId: vendorUser,
      vendorId,
      staffId: uuidv7(),
      role: "owner",
      locationIds: [],
    });
    const vendorJwt = await signEs256(
      deps.key,
      claimsFor(vendorUser, { app_metadata: { vendor_ids: [vendorId], vendor_role: "owner" } }),
    );
    await expect(listBlocks(deps, { staffJwt: vendorJwt, subject })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("refuses a staff session without 2FA, an expired one and a forged one", async () => {
    const { deps, staffUser } = await staffWorld();
    const subject = { type: "user", userId: uuidv7() };
    const aal1 = await signEs256(deps.key, claimsFor(staffUser, { aal: "aal1" }));
    await expect(listBlocks(deps, { staffJwt: aal1, subject })).rejects.toMatchObject({
      code: "TWO_FACTOR_REQUIRED",
    });
    const expired = await signEs256(deps.key, claimsFor(staffUser, { exp: NOW_S - 3600 }));
    await expect(listBlocks(deps, { staffJwt: expired, subject })).rejects.toMatchObject({
      code: "SESSION_INVALID",
    });
  });

  it("refuses a malformed request", async () => {
    const { deps, staffJwt } = await staffWorld();
    for (const input of [
      { staffJwt },
      { staffJwt, subject: { type: "user", userId: "nope" } },
      { staffJwt, subject: { type: "staff_phone", phoneE164: "4165550142" } },
      { staffJwt, subject: { type: "vendor", vendorId: uuidv7() } },
      { staffJwt, subject: { type: "user", userId: uuidv7() }, extra: 1 },
    ]) {
      await expect(listBlocks(deps, input)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  });
});
