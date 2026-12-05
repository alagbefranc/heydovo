import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";

import {
  DAY,
  actorOf,
  addStaff,
  applyAs,
  approvedVendor,
  key,
  meta,
  must,
  setup,
  verifyPhone,
} from "./helpers";

const PHONE = "+12045550199";

describe("staff phone verification (§17)", () => {
  it("the right code verifies the number and publishes the staff change", async () => {
    const t = setup();
    const v = await applyAs(t);
    const out = await verifyPhone(t, v.ownerStaffId, PHONE);
    expect(out).toMatchObject({ staffId: v.ownerStaffId, phoneE164: PHONE });
    expect(must(t.memory.state.staff.get(v.ownerStaffId))).toMatchObject({
      phoneE164: PHONE,
      pendingChallengeId: undefined,
    });
    expect(t.memory.state.phones.get(PHONE)).toBe(v.authUserId);
    expect(t.events("vendor.updated").at(-1)?.data).toMatchObject({
      changedFields: ["staff"],
      staff: [
        { staffId: v.ownerStaffId, authUserId: v.authUserId, active: true, phoneVerified: true },
      ],
    });
    // A repeat after success answers the same.
    await expect(
      t.h.confirmStaffPhone(
        { actor: actorOf(t, v.ownerStaffId), phoneE164: PHONE, code: "123456" },
        meta(),
      ),
    ).resolves.toEqual(out);
  });

  it("a wrong code is OTP_INCORRECT and verifies nothing; an expired challenge is OTP_EXPIRED", async () => {
    const t = setup();
    const v = await applyAs(t);
    const actor = actorOf(t, v.ownerStaffId);
    await t.h.startStaffPhoneVerification(
      { actor, phoneE164: PHONE, idempotencyKey: key() },
      meta(),
    );
    await expect(
      t.h.confirmStaffPhone({ actor, phoneE164: PHONE, code: "000000" }, meta()),
    ).rejects.toMatchObject({ code: "OTP_INCORRECT" });
    expect(must(t.memory.state.staff.get(v.ownerStaffId)).phoneE164).toBeUndefined();
    expect(t.memory.state.phones.size).toBe(0);
    t.advance(DAY);
    await expect(
      t.h.confirmStaffPhone({ actor, phoneE164: PHONE, code: "123456" }, meta()),
    ).rejects.toMatchObject({ code: "OTP_EXPIRED" });
    await expect(
      t.h.confirmStaffPhone({ actor, phoneE164: "+12045550000", code: "123456" }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("the store's public phone: its owner may verify it as their own; anyone else is PHONE_IN_USE (D-074, D-132)", async () => {
    const t = setup();
    const v = await applyAs(t);
    must(t.memory.state.vendors.get(v.vendorId)).publicPhoneE164 = PHONE;
    const staffId = addStaff(t, v.vendorId, "manager", [], crypto.randomUUID());
    await expect(
      t.h.startStaffPhoneVerification(
        { actor: actorOf(t, staffId), phoneE164: PHONE, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "PHONE_IN_USE" });
    await expect(verifyPhone(t, v.ownerStaffId, PHONE)).resolves.toMatchObject({
      phoneE164: PHONE,
    });
    expect(t.memory.state.phones.get(PHONE)).toBe(v.authUserId);
  });

  it("a number another person holds is PHONE_IN_USE; the same person at a second vendor keeps it (D-059)", async () => {
    const t = setup();
    const a = await approvedVendor(t);
    const b = await approvedVendor(t);
    const person = crypto.randomUUID();
    const atA = addStaff(t, a.vendorId, "staff", [], person);
    const atB = addStaff(t, b.vendorId, "manager", [], person);
    await verifyPhone(t, atA, PHONE);
    await expect(verifyPhone(t, atB, PHONE)).resolves.toMatchObject({ phoneE164: PHONE });
    const stranger = addStaff(t, b.vendorId, "staff");
    await expect(
      t.h.startStaffPhoneVerification(
        { actor: actorOf(t, stranger), phoneE164: PHONE, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "PHONE_IN_USE" });
    expect(t.calls.otpStarted.filter((p) => p === PHONE)).toHaveLength(2);
    const found = (await t.h.getStaffByPhone({ phoneE164: PHONE }, meta())) as {
      items: { staffId: string; vendorId: string; vendorStatus: string }[];
    };
    expect(found.items.map((i) => i.staffId).sort()).toEqual([atA, atB].sort());
    expect(found.items.every((i) => i.vendorStatus === "approved")).toBe(true);
  });

  it("a changed number is verified again and the old one is freed", async () => {
    const t = setup();
    const v = await applyAs(t);
    await verifyPhone(t, v.ownerStaffId, PHONE);
    const actor = actorOf(t, v.ownerStaffId);
    await t.h.startStaffPhoneVerification(
      { actor, phoneE164: "+12045550198", idempotencyKey: key() },
      meta(),
    );
    // Until the new code is confirmed, the old number stays the verified one.
    expect(must(t.memory.state.staff.get(v.ownerStaffId)).phoneE164).toBe(PHONE);
    await t.h.confirmStaffPhone({ actor, phoneE164: "+12045550198", code: "123456" }, meta());
    expect(t.memory.state.phones.has(PHONE)).toBe(false);
    await expect(t.h.getStaffByPhone({ phoneE164: PHONE }, meta())).resolves.toEqual({ items: [] });
  });

  it("a confirm whose write fails frees the number it just claimed", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const staff = addStaff(t, v.vendorId, "staff");
    const actor = actorOf(t, staff);
    await t.h.startStaffPhoneVerification(
      { actor, phoneE164: PHONE, idempotencyKey: key() },
      meta(),
    );
    must(t.memory.state.vendors.get(v.vendorId)).status = "closed";
    await expect(
      t.h.confirmStaffPhone({ actor, phoneE164: PHONE, code: t.control.otpCode }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state.phones.has(PHONE)).toBe(false);
  });

  it("without auth-security's codes the phone methods answer UNAVAILABLE", async () => {
    const t = setup();
    const v = await applyAs(t);
    t.control.otpFails = true;
    await expect(
      t.h.startStaffPhoneVerification(
        { actor: actorOf(t, v.ownerStaffId), phoneE164: PHONE, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("getStaffByPhone returns verified numbers only, never a closed vendor's", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const s = addStaff(t, v.vendorId, "staff");
    must(t.memory.state.staff.get(s)).pendingPhoneE164 = "+12045550150";
    await expect(t.h.getStaffByPhone({ phoneE164: "+12045550150" }, meta())).resolves.toEqual({
      items: [],
    });
    await verifyPhone(t, s, "+12045550151");
    must(t.memory.state.vendors.get(v.vendorId)).status = "closed";
    await expect(t.h.getStaffByPhone({ phoneE164: "+12045550151" }, meta())).resolves.toEqual({
      items: [],
    });
  });
});

describe("alert recipients (§17, D-059)", () => {
  it("new orders: the owner and that location's managers; documents: owner and every manager; payouts: owner", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const here = addStaff(t, v.vendorId, "manager", [v.locationId]);
    const elsewhere = addStaff(t, v.vendorId, "manager", [uuidv7()]);
    const staff = addStaff(t, v.vendorId, "staff", [v.locationId]);
    const unverified = addStaff(t, v.vendorId, "manager", [v.locationId]);
    await verifyPhone(t, here, "+12045550161");
    await verifyPhone(t, elsewhere, "+12045550162");
    await verifyPhone(t, staff, "+12045550163");
    const ids = async (kind: string) =>
      (
        (await t.h.getAlertRecipients({ locationId: v.locationId, kind }, meta())) as {
          items: { staffId: string }[];
        }
      ).items
        .map((i) => i.staffId)
        .sort();
    expect(await ids("new_order")).toEqual([v.ownerStaffId, here].sort());
    expect(await ids("document")).toEqual([v.ownerStaffId, here, elsewhere].sort());
    expect(await ids("payout")).toEqual([v.ownerStaffId]);
    expect(await ids("security")).toEqual([v.ownerStaffId]);
    expect((await ids("new_order")).includes(unverified)).toBe(false);
    await expect(
      t.h.getAlertRecipients({ locationId: uuidv7(), kind: "payout" }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("pause and resume (§17, D-059, D-074)", () => {
  it("owner and manager only; a manager only at their own location; the door is on the event", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const manager = addStaff(t, v.vendorId, "manager", [v.locationId]);
    const otherManager = addStaff(t, v.vendorId, "manager", []);
    const staff = addStaff(t, v.vendorId, "staff", [v.locationId]);
    const pause = (staffId: string, via: "portal" | "link" = "portal") =>
      t.h.pauseLocation(
        { locationId: v.locationId, actor: actorOf(t, staffId, via), idempotencyKey: key() },
        meta(),
      );
    await expect(pause(staff)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(pause(otherManager)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const first = await pause(manager, "link");
    expect(first).toMatchObject({ locationId: v.locationId, paused: true });
    expect(t.events("vendor.paused")[0]).toMatchObject({
      actor: { kind: "vendor", id: manager, via: "link" },
      data: { vendorId: v.vendorId, locationId: v.locationId },
    });
    // Pausing a paused location answers the same and publishes nothing new.
    await expect(pause(v.ownerStaffId)).resolves.toEqual(first);
    expect(t.events("vendor.paused")).toHaveLength(1);
    const resume = (staffId: string) =>
      t.h.resumeLocation(
        { locationId: v.locationId, actor: actorOf(t, staffId, "sms"), idempotencyKey: key() },
        meta(),
      );
    await expect(resume(staff)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(resume(v.ownerStaffId)).resolves.toMatchObject({ paused: false });
    expect(t.events("vendor.resumed")[0]?.actor).toMatchObject({ via: "sms" });
  });

  it("a vendor not approved cannot pause (FORBIDDEN), whatever the door (D-023)", async () => {
    const t = setup();
    const v = await applyAs(t);
    const locationId = must(
      [...t.memory.state.locations.values()].find((l) => l.vendorId === v.vendorId),
    ).id;
    await expect(
      t.h.pauseLocation(
        { locationId, actor: actorOf(t, v.ownerStaffId, "sms"), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(t.events("vendor.paused")).toEqual([]);
  });

  it("another vendor's location is NOT_FOUND; a vendor paused by staff cannot resume itself", async () => {
    const t = setup();
    const a = await approvedVendor(t);
    const b = await approvedVendor(t);
    await expect(
      t.h.pauseLocation(
        { locationId: b.locationId, actor: actorOf(t, a.ownerStaffId), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    must(t.memory.state.vendors.get(a.vendorId)).status = "paused";
    await expect(
      t.h.resumeLocation(
        { locationId: a.locationId, actor: actorOf(t, a.ownerStaffId), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VENDOR_NOT_APPROVED" });
  });
});
