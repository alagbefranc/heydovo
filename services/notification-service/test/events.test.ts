import { EVENTS } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { envelope, MINUTE, setup, START } from "./helpers";

/**
 * Vendor new-order alerts (§17, D-074, D-039): one message per on-duty recipient through
 * `message.send`, each with its own action record (the button token as `va:<token>`), the plain
 * form asking naturally and naming the ref, never a code or a keyword; a reminder at half the
 * accept time, ended by acceptance, decline or cancellation. Also the consent copy and erasure.
 */

const LOCATION = uuidv7();
const OWNER = { staffId: uuidv7(), role: "owner" as const, phoneE164: "+12045550101" };
const MANAGER = {
  staffId: uuidv7(),
  role: "manager" as const,
  phoneE164: "+15145550102",
  locale: "fr" as const,
};
const TOTALS = {
  itemsSubtotalCents: 2500,
  itemsTaxCents: 0,
  feesTaxCents: 33,
  taxCents: 33,
  deliveryFeeCents: 0,
  serviceFeeCents: 250,
  totalCents: 2783,
};

function confirmed(overrides: Record<string, unknown> = {}) {
  const orderId = uuidv7();
  return envelope(EVENTS["order.confirmed"], {
    orderId,
    ref: "D4821",
    userId: uuidv7(),
    vendorId: uuidv7(),
    locationId: LOCATION,
    fulfilment: "delivery",
    totals: TOTALS,
    acceptDeadline: new Date(START + 10 * MINUTE).toISOString(),
    itemsLine: "Garri 2 kg x2, Palm Oil 1 L",
    ...overrides,
  });
}

const sends = (t: ReturnType<typeof setup>) =>
  t.state().events.filter((e) => e.type === "message.send");

describe("order.confirmed: the vendor's new-order alert", () => {
  it("one message.send per recipient, each with its own button token, in the recipient's language", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    const event = confirmed();
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(t.issued.map((i) => i.staffId)).toEqual([OWNER.staffId, MANAGER.staffId]);
    expect(new Set(t.issued.map((i) => i.idempotencyKey)).size).toBe(2);
    const out = sends(t);
    expect(out.map((e) => (e.data as { toE164: string }).toE164)).toEqual([
      OWNER.phoneE164,
      MANAGER.phoneE164,
    ]);
    const [en, fr] = out.map((e) => e.data);
    expect(en?.["text"]).toBe(
      "New order D4821: Garri 2 kg x2, Palm Oil 1 L. $25.00, delivery. Can you take it, and when will it be ready? Please answer within 10 min.",
    );
    expect(en?.["buttons"]).toEqual([
      { id: "va:tok00000000000000000001:accept", label: "Accept" },
      { id: "va:tok00000000000000000001:decline", label: "Decline" },
    ]);
    expect(en?.["priority"]).toBe("high");
    expect(fr?.["text"]).toContain("Nouvelle commande D4821");
    expect(fr?.["buttons"]).toEqual([
      { id: "va:tok00000000000000000002:accept", label: "Accepter" },
      { id: "va:tok00000000000000000002:decline", label: "Refuser" },
    ]);
    expect(fr?.["locale"]).toBe("fr");
  });

  it("asks auth-security for one record bound to the order: refType with refId (§17)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    expect(t.issued[0]).toMatchObject({
      refType: "order",
      refId: (event.data as { orderId: string }).orderId,
      actions: ["accept", "decline"],
    });
  });

  it("an order settled before its order.confirmed arrives is never alerted (events out of order)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    await t.h.handleEvent(envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId }));
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(t.issued).toEqual([]);
    expect(sends(t)).toEqual([]);
    t.advance(6 * MINUTE);
    await t.h.sendDueReminders(uuidv7());
    expect(sends(t)).toEqual([]);
  });

  it("a second order.confirmed for an order already alerted sends nothing and issues no token", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    await t.h.handleEvent(envelope(EVENTS["order.confirmed"], event.data as never, START + MINUTE));
    expect(t.issued).toHaveLength(1);
    expect(sends(t)).toHaveLength(1);
  });

  it("nobody reached (no recipient, or every phone frozen): a new_order_unseen warning", async () => {
    const t = setup();
    await expect(t.h.handleEvent(confirmed())).resolves.toBe("processed");
    t.recipients.set(LOCATION, [OWNER]);
    t.control.blockedPhones.add(OWNER.phoneE164);
    await t.h.handleEvent(confirmed());
    const warnings = t.lines.filter((l) => l.includes('"new_order_unseen"'));
    expect(warnings).toHaveLength(2);
    expect(warnings.join()).toContain('"level":"warn"');
    expect(sends(t)).toEqual([]);
  });

  it("an event stamped after its deadline still keeps the reminder before the deadline", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const base = confirmed();
    await t.h.handleEvent(
      envelope(EVENTS["order.confirmed"], base.data as never, START + 20 * MINUTE),
    );
    const alerts = t.state().alerts;
    expect(alerts).toHaveLength(1);
    for (const alert of alerts) {
      expect(alert.remindAt.getTime()).toBeLessThanOrEqual(alert.acceptDeadline.getTime());
    }
  });

  it("asks naturally, names the ref, and never asks for a code or a keyword (D-039, D-074)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    const text = (sends(t)[0]?.data as { text: string }).text;
    expect(text).toContain("D4821");
    expect(text).toMatch(/\?/);
    expect(text).not.toMatch(/\b(YES|OUI|STOP|ARRÊT|code|reply with|type)\b/i);
  });

  it("without the items line the alert points to the dashboard", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed({ itemsLine: undefined }));
    expect((sends(t)[0]?.data as { text: string }).text).toContain("items in your dashboard");
  });

  it("a recipient whose phone is frozen is skipped; the others still get it", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    t.control.blockedPhones.add(OWNER.phoneE164);
    await t.h.handleEvent(confirmed());
    expect(sends(t).map((e) => (e.data as { toE164: string }).toE164)).toEqual([MANAGER.phoneE164]);
  });

  it("a redelivered event sends nothing again and issues no new token (which would void the first)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    await expect(t.h.handleEvent(event)).resolves.toBe("duplicate");
    expect(sends(t)).toHaveLength(1);
    expect(t.issued).toHaveLength(1);
  });

  it("two deliveries of one event at once ask auth-security once per recipient (a second token would void the first)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await Promise.all([t.h.handleEvent(event), t.h.handleEvent(event)]);
    expect(t.issued).toHaveLength(1);
    expect(sends(t)).toHaveLength(1);
  });

  it("order.confirmed, its settling event and the reminder take the same per-order lock (no alert or reminder for a settled order)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    await t.h.handleEvent(event);
    t.advance(5 * MINUTE);
    await t.h.sendDueReminders(uuidv7());
    await t.h.handleEvent(envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId }));
    expect(t.locks).toEqual([`order:${orderId}`, `order:${orderId}`, `order:${orderId}`]);
  });

  it("vendor-service failing: the event fails (the queue retries), nothing half-sent", async () => {
    const t = setup();
    t.control.recipientsFail = true;
    await expect(t.h.handleEvent(confirmed())).rejects.toThrow();
    expect(t.state().events).toEqual([]);
    expect(t.state().seen.size).toBe(0);
  });

  it("logs each send without the phone number or the text", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    expect(t.state().log).toEqual([
      expect.objectContaining({
        recipientType: "vendor_staff",
        recipientId: OWNER.staffId,
        channel: "text",
        templateKey: "vendor.new_order",
        status: "queued",
        providerId: sends(t)[0]?.id,
      }),
    ]);
    const kept = JSON.stringify([t.state().log, t.lines]);
    expect(kept).not.toContain(OWNER.phoneE164);
    expect(kept).not.toContain("Garri");
  });

  it("an order already past its accept time alerts nobody", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed({ acceptDeadline: new Date(START - MINUTE).toISOString() }));
    expect(sends(t)).toEqual([]);
    expect(t.issued).toEqual([]);
  });
});

describe("the new-order alerts feature flag (NEW_ORDER_ALERTS)", () => {
  it("off: order.confirmed is acknowledged, nobody is asked, nothing is sent, no reminder is set", async () => {
    const t = setup({ newOrderAlerts: false });
    t.recipients.set(LOCATION, [OWNER]);
    await expect(t.h.handleEvent(confirmed())).resolves.toBe("ignored");
    expect(t.issued).toEqual([]);
    expect(sends(t)).toEqual([]);
    t.advance(6 * MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    expect(t.issued).toEqual([]);
  });

  it("off: a malformed order.confirmed is still invalid (dead-lettered)", async () => {
    const t = setup({ newOrderAlerts: false });
    await expect(t.h.handleEvent({ ...confirmed(), data: {} })).resolves.toBe("invalid");
  });

  it("off after an alert was sent: its reminder is not sent while off", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    t.flags.newOrderAlerts = false;
    t.advance(6 * MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    expect(t.issued).toHaveLength(1);
  });
});

describe("the reminder at half the accept time (§17)", () => {
  it("goes to the same list at half the time, with fresh tokens and the minutes left, once", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    await t.h.handleEvent(confirmed());
    t.advance(4 * MINUTE);
    await t.h.sendDueReminders(uuidv7());
    expect(sends(t)).toHaveLength(2);
    t.advance(MINUTE);
    await t.h.sendDueReminders(uuidv7());
    const reminders = sends(t).slice(2);
    expect(reminders.map((e) => (e.data as { text: string }).text)).toEqual([
      "Reminder: D4821 is still waiting, with 5 min left to accept. Can you take it?",
      "Rappel : D4821 attend toujours, il reste 5 min pour l'accepter. Pouvez-vous la prendre?",
    ]);
    expect((reminders[0]?.data as { buttons: { id: string }[] }).buttons[0]?.id).toBe(
      "va:tok00000000000000000003:accept",
    );
    t.advance(MINUTE);
    await t.h.sendDueReminders(uuidv7());
    expect(sends(t)).toHaveLength(4);
  });

  it("two reminder runs at once issue one set of fresh tokens", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    t.advance(5 * MINUTE);
    await Promise.all([t.h.sendDueReminders(uuidv7()), t.h.sendDueReminders(uuidv7())]);
    expect(t.issued).toHaveLength(2);
    expect(sends(t)).toHaveLength(2);
  });

  for (const type of ["order.accepted", "order.declined", "order.cancelled"] as const) {
    it(`${type} ends it`, async () => {
      const t = setup();
      t.recipients.set(LOCATION, [OWNER]);
      const event = confirmed();
      await t.h.handleEvent(event);
      const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
      const data =
        type === "order.cancelled"
          ? { orderId, ref: "D4821", by: "system", reason: "not accepted", refundCents: 0 }
          : { orderId, ref: "D4821", vendorId };
      await expect(t.h.handleEvent(envelope(EVENTS[type] as never, data as never))).resolves.toBe(
        "processed",
      );
      t.advance(6 * MINUTE);
      await t.h.sendDueReminders(uuidv7());
      expect(sends(t)).toHaveLength(1);
    });
  }
});

describe("consent and erasure", () => {
  it("keeps the newest marketing consent per person, and nothing for other kinds", async () => {
    const t = setup();
    const userId = uuidv7();
    const at = (ms: number, granted: boolean, kind = "marketing_casl") =>
      envelope(EVENTS["consent.changed"], { userId, kind, granted, version: "v1" } as never, ms);
    await t.h.handleEvent(at(START + 2 * MINUTE, true));
    await t.h.handleEvent(at(START + MINUTE, false));
    expect(t.state().consents.get(userId)?.granted).toBe(true);
    await t.h.handleEvent(at(START + 3 * MINUTE, false, "terms"));
    expect(t.state().consents.get(userId)?.granted).toBe(true);
  });

  it("a consent.changed delivered after user.closed does not bring the person back (§22)", async () => {
    const t = setup();
    const userId = uuidv7();
    await t.h.handleEvent(
      envelope(EVENTS["user.closed"], {
        userId,
        mode: "delete",
        closedAt: new Date(START).toISOString(),
        erasureDueAt: new Date(START + 30 * 86_400_000).toISOString(),
      }),
    );
    await t.h.handleEvent(
      envelope(
        EVENTS["consent.changed"],
        { userId, kind: "marketing_casl", granted: true, version: "v1" },
        START - MINUTE,
      ),
    );
    expect(t.state().consents.has(userId)).toBe(false);
  });

  it("user.closed erases the person's log and consent copy and answers privacy.erasure_completed (§22)", async () => {
    const t = setup();
    const userId = uuidv7();
    t.state().log.push({
      id: uuidv7(),
      recipientType: "user",
      recipientId: userId,
      channel: "email",
      templateKey: "email.security_code",
      status: "sent",
      createdAt: new Date(START),
    });
    await t.h.handleEvent(
      envelope(EVENTS["consent.changed"], {
        userId,
        kind: "marketing_casl",
        granted: true,
        version: "v1",
      }),
    );
    await t.h.handleEvent(
      envelope(EVENTS["user.closed"], {
        userId,
        mode: "delete",
        closedAt: new Date(START).toISOString(),
        erasureDueAt: new Date(START + 30 * 86_400_000).toISOString(),
      }),
    );
    expect(t.state().log).toEqual([]);
    expect(t.state().consents.has(userId)).toBe(false);
    const answer = t.state().events.find((e) => e.type === "privacy.erasure_completed");
    expect(answer?.data).toEqual({ userId, service: "notification-service" });
  });

  it("a message that breaks its contract is invalid (dead-letter it); a consumed type not built yet is acknowledged", async () => {
    const t = setup();
    await expect(t.h.handleEvent({ type: "order.confirmed", data: {} })).resolves.toBe("invalid");
    await expect(t.h.handleEvent("nonsense")).resolves.toBe("invalid");
    const later = envelope(EVENTS["vendor.document_expiring"], {
      vendorId: uuidv7(),
      documentId: uuidv7(),
      docKind: "business_reg",
      expiresAt: "2027-01-01",
      daysLeft: 30,
    } as never);
    await expect(t.h.handleEvent(later)).resolves.toBe("ignored");
  });
});

describe("retention (§22)", () => {
  it("the daily job deletes log entries older than 12 months and keeps newer ones", async () => {
    const t = setup();
    const row = (ageDays: number) => ({
      id: uuidv7(),
      recipientType: "user" as const,
      recipientId: uuidv7(),
      channel: "email" as const,
      templateKey: "email.security_code",
      status: "sent" as const,
      createdAt: new Date(START - ageDays * 86_400_000),
    });
    t.state().log.push(row(400), row(10));
    await t.h.runDaily(uuidv7());
    expect(t.state().log).toHaveLength(1);
  });

  it("the daily job forgets processed event ids older than 12 months, never newer ones", async () => {
    const t = setup();
    const old = envelope(EVENTS["consent.changed"], {
      userId: uuidv7(),
      kind: "terms",
      granted: true,
      version: "v1",
    });
    await t.h.handleEvent(old);
    t.advance(366 * 86_400_000);
    const recent = envelope(EVENTS["consent.changed"], {
      userId: uuidv7(),
      kind: "terms",
      granted: true,
      version: "v1",
    });
    await t.h.handleEvent(recent);
    await t.h.runDaily(uuidv7());
    expect([...t.state().seen.keys()]).toEqual([recent.id]);
  });
});
