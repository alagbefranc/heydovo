import { orderBookingEvents } from "@heydovo/contracts";
import type { Envelope, EventDef, StaffActor, VendorActor } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { Deps } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { createMemoryStore } from "./memory-store";

export const meta = () => ({ correlationId: uuidv7() });
export const key = (label = "k") => `${label}-${uuidv7()}`;

/** A Wednesday, noon UTC. */
export const START = Date.parse("2026-12-02T12:00:00.000Z");
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const USER = "00000000-0000-7000-8000-00000000a001";
export const OTHER_USER = "00000000-0000-7000-8000-00000000a002";
export const VENDOR = "00000000-0000-7000-8000-00000000b001";
export const OTHER_VENDOR = "00000000-0000-7000-8000-00000000b002";

export const vendor = (overrides: Partial<VendorActor> = {}): VendorActor => ({
  kind: "vendor",
  id: "00000000-0000-7000-8000-00000000b101",
  vendorId: VENDOR,
  role: "owner",
  locationIds: [],
  vendorStatus: "approved",
  via: "portal",
  ...overrides,
});

export const staff = (role: StaffActor["role"] = "support", id?: string): StaffActor => ({
  kind: "staff",
  id: id ?? "00000000-0000-7000-8000-00000000c101",
  role,
  via: "admin_portal",
});

/** Approval ids are 22 characters of base64url (packages/contracts ApprovalId). */
export const approval = (n: number) => `approval${String(n).padStart(14, "0")}`;

/** Everything the handlers need, in memory, with fakes that record what they were asked. */
export function setup() {
  let clock = START;
  const now = () => clock;
  const memory = createMemoryStore(now);
  const lines: string[] = [];
  const objects = new Set<string>();
  const deleted: string[][] = [];
  const copiesErased: { keys: string[]; idempotencyKey: string }[] = [];
  const control: {
    r2Fails: boolean;
    copiesFail: boolean;
    /** Runs while r2-backup erases copies. */
    onErase?: () => Promise<unknown>;
    /** Calls r2-backup still answers: Cloudflare refuses the 33rd call to a Worker in one run. */
    callsLeft: number;
  } = { r2Fails: false, copiesFail: false, callsLeft: Infinity };
  const deps: Deps = {
    store: memory.store,
    now,
    logger: (correlationId) =>
      createLogger({
        service: "reviews-disputes-service",
        correlationId,
        sink: (line) => lines.push(line),
      }),
    evidence: {
      exists: (k) => Promise.resolve(objects.has(k)),
      delete(keys) {
        if (control.r2Fails) return Promise.reject(new Error("r2 down"));
        deleted.push([...keys]);
        for (const k of keys) objects.delete(k);
        return Promise.resolve();
      },
    },
    copies: {
      async eraseCopies(input) {
        if (control.copiesFail) throw new Error("backup down");
        if (control.callsLeft === 0) throw new Error("too many calls");
        control.callsLeft -= 1;
        await control.onErase?.();
        copiesErased.push(input);
        return { copiesDeleted: input.keys.length };
      },
    },
    settings: { refundTwoPersonThresholdCents: 10_000 },
  };
  const h = createHandlers(deps);
  /** An event as it arrives off the queue (not handled yet). */
  const envelope = <Type extends string, Data extends z.ZodType>(
    def: EventDef<Type, Data>,
    data: z.input<Data>,
  ): Envelope =>
    JSON.parse(
      JSON.stringify(
        buildEnvelope(
          def,
          { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
          now,
        ),
      ),
    ) as Envelope;
  const deliver = async <Type extends string, Data extends z.ZodType>(
    def: EventDef<Type, Data>,
    data: z.input<Data>,
  ): Promise<{ envelope: Envelope; outcome: unknown }> => {
    const built = envelope(def, data);
    return { envelope: built, outcome: await h.handleEvent(structuredClone(built)) };
  };
  return {
    h,
    deps,
    memory,
    lines,
    objects,
    deleted,
    copiesErased,
    control,
    envelope,
    deliver,
    /** An evidence photo uploaded under its order or booking (`{refType}/{refId}/...`). */
    photo: (refType: "order" | "booking", refId: string, n = 1) => {
      const k = `${refType}/${refId}/photo-${n}.jpg`;
      objects.add(k);
      return k;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    events: (type: string) => memory.state.events.filter((e) => e.type === type),
  };
}

export type T = ReturnType<typeof setup>;

/** An order confirmed for `userId` by VENDOR, and optionally delivered and completed. */
export async function order(
  t: T,
  options: {
    orderId?: string;
    userId?: string;
    vendorId?: string;
    delivered?: boolean;
    completed?: boolean;
  } = {},
): Promise<string> {
  const orderId = options.orderId ?? uuidv7();
  await t.deliver(orderBookingEvents["order.confirmed"], {
    orderId,
    ref: `D${String(Math.floor(Math.random() * 90_000) + 10_000)}`,
    userId: options.userId ?? USER,
    vendorId: options.vendorId ?? VENDOR,
    locationId: uuidv7(),
    fulfilment: "delivery",
    totals: {
      itemsSubtotalCents: 2000,
      itemsTaxCents: 0,
      feesTaxCents: 0,
      taxCents: 0,
      deliveryFeeCents: 500,
      serviceFeeCents: 250,
      totalCents: 2750,
    },
    acceptDeadline: new Date(START + HOUR).toISOString(),
  });
  if (options.delivered ?? true) {
    await t.deliver(orderBookingEvents["order.delivered"], { orderId, ref: "D10000" });
  }
  if (options.completed ?? true) {
    await t.deliver(orderBookingEvents["order.completed"], { orderId, ref: "D10000" });
  }
  return orderId;
}

/** A booking confirmed for `userId` by VENDOR, optionally completed. */
export async function booking(
  t: T,
  options: { userId?: string; completed?: boolean } = {},
): Promise<string> {
  const bookingId = uuidv7();
  await t.deliver(orderBookingEvents["booking.confirmed"], {
    bookingId,
    ref: "B12345",
    userId: options.userId ?? USER,
    vendorId: VENDOR,
    slotStart: new Date(START).toISOString(),
    slotEnd: new Date(START + HOUR).toISOString(),
    emergency: false,
  });
  if (options.completed ?? true) {
    await t.deliver(orderBookingEvents["booking.completed"], { bookingId, ref: "B12345" });
  }
  return bookingId;
}

export async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error("expected a refusal");
}
