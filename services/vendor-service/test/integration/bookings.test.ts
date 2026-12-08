import { orderBookingEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * Trades bookings, vendor-service's part (D-166 items 14, 20, 22; D-171) through this Worker's
 * real `OrderBookingApi` over RPC and its real queue handler, on a real Postgres (every migration,
 * `svc_vendor_app` under RLS): the hold's length, `booking.confirmed` booking the slot,
 * `booking.cancelled` and `releaseSlot` freeing only that booking's slot, a redelivered event.
 */

const setup: Integration = inject("integration");

type Stub = Record<string, ((input: unknown, meta: unknown) => Promise<unknown>) | undefined>;
const stubs = exports as unknown as Record<string, Stub>;
async function call(method: string, input: unknown): Promise<unknown> {
  const fn = stubs["OrderBookingApi"]?.[method];
  if (fn === undefined) throw new Error(`no OrderBookingApi.${method}`);
  return await fn(input, { correlationId: uuidv7() });
}
const key = () => `it-${uuidv7()}`;
const HOUR = 3_600_000;

describe.skipIf(setup.skip !== undefined)(
  `booking events keep a paid slot, real Worker and Postgres${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;
    const vendorId = ids.tradeVendorId;
    const slotOf = (i: number) => {
      const startsAt = ids.bookingSlotStarts[i] ?? "";
      return { startsAt, endsAt: new Date(Date.parse(startsAt) + HOUR).toISOString() };
    };
    const hold = (i: number, bookingId: string) =>
      call("holdSlot", { vendorId, ...slotOf(i), bookingId, idempotencyKey: key() }) as Promise<{
        slotId: string;
        holdExpiresAt: string;
      }>;
    const free = async (i: number) => {
      const { startsAt, endsAt } = slotOf(i);
      const out = (await call("getAvailability", {
        vendorId,
        range: { from: startsAt, to: endsAt },
      })) as { slots: unknown[] };
      return out.slots.length === 1;
    };

    /**
     * One event through the Worker's real queue handler; returns ack or retry. Stand-in: the batch
     * is built by hand, so no real Queue, delivery, retry count or dead-letter queue is exercised
     * (as in the other services' tests); wrangler.jsonc's consumer settings are not run here.
     */
    async function deliver(envelope: unknown): Promise<string[]> {
      const outcomes: string[] = [];
      await worker.queue(
        {
          queue: "heydovo-local-vendor-service",
          messages: [
            {
              id: uuidv7(),
              timestamp: new Date(),
              body: JSON.parse(JSON.stringify(envelope)) as unknown,
              attempts: 1,
              ack: () => outcomes.push("ack"),
              retry: () => outcomes.push("retry"),
            },
          ],
          ackAll: () => undefined,
          retryAll: () => outcomes.push("retryAll"),
        } as never,
        env,
      );
      return outcomes;
    }
    const event = (
      type: "booking.confirmed" | "booking.cancelled" | "booking.no_show",
      data: unknown,
    ) =>
      buildEnvelope(
        orderBookingEvents[type] as never,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key() },
        () => Date.now(),
      );
    const confirmed = (i: number, bookingId: string) =>
      event("booking.confirmed", {
        bookingId,
        ref: "B4821",
        userId: uuidv7(),
        vendorId,
        slotStart: slotOf(i).startsAt,
        slotEnd: slotOf(i).endsAt,
        emergency: false,
      });
    const cancelled = (bookingId: string) =>
      event("booking.cancelled", {
        bookingId,
        ref: "B4821",
        by: "user",
        reason: "changed plans",
        refundCents: 0,
        late: false,
      });

    it("the hold outlasts the pay link by 5 minutes; booking.confirmed books it for good; a redelivery is applied once", async () => {
      const booking = uuidv7();
      const before = Date.now();
      const held = await hold(0, booking);
      const life = Date.parse(held.holdExpiresAt) - before;
      expect(life).toBeGreaterThanOrEqual(35 * 60_000 - 1_000);
      expect(life).toBeLessThanOrEqual(35 * 60_000 + 60_000);
      expect(await free(0)).toBe(false);

      const envelope = confirmed(0, booking);
      expect(await deliver(envelope)).toEqual(["ack"]);
      expect(await deliver(envelope)).toEqual(["ack"]);
      // Booked: never offered or held again, by another booking or by its own.
      expect(await free(0)).toBe(false);
      await expect(hold(0, uuidv7())).rejects.toMatchObject({ code: "SLOT_TAKEN" });
      await expect(hold(0, booking)).rejects.toMatchObject({ code: "SLOT_TAKEN" });
      // An older caller's release (no booking) leaves a booked slot alone; another booking's is NOT_FOUND.
      expect(await call("releaseSlot", { slotId: held.slotId, idempotencyKey: key() })).toEqual({
        slotId: held.slotId,
        released: true,
      });
      await expect(
        call("releaseSlot", { slotId: held.slotId, bookingId: uuidv7(), idempotencyKey: key() }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await free(0)).toBe(false);

      // booking.no_show: the slot stays booked.
      expect(
        await deliver(
          event("booking.no_show", {
            bookingId: booking,
            ref: "B4821",
            by: "user",
            arrivedAt: slotOf(0).startsAt,
            graceEndsAt: new Date(Date.parse(slotOf(0).startsAt) + 15 * 60_000).toISOString(),
          }),
        ),
      ).toEqual(["ack"]);
      expect(await free(0)).toBe(false);

      // Its own booking's release frees it (D-166 item 22).
      expect(
        await call("releaseSlot", {
          slotId: held.slotId,
          bookingId: booking,
          idempotencyKey: key(),
        }),
      ).toEqual({ slotId: held.slotId, released: true });
      expect(await free(0)).toBe(true);
    });

    it("booking.cancelled frees the booked slot; a confirm arriving after it books nothing", async () => {
      const booking = uuidv7();
      await hold(1, booking);
      expect(await deliver(confirmed(1, booking))).toEqual(["ack"]);
      expect(await deliver(cancelled(booking))).toEqual(["ack"]);
      expect(await free(1)).toBe(true);

      const late = uuidv7();
      await hold(2, late);
      expect(await deliver(cancelled(late))).toEqual(["ack"]);
      expect(await deliver(confirmed(2, late))).toEqual(["ack"]);
      expect(await free(2)).toBe(true);
    });

    it("a confirm for a booking that does not hold the slot leaves the holder's hold as it is", async () => {
      const holder = uuidv7();
      const held = await hold(1, holder);
      expect(await deliver(confirmed(1, uuidv7()))).toEqual(["ack"]);
      // Not booked: still the holder's hold, which its own re-hold extends (a booked slot is never
      // held again, even by its own booking).
      expect(await hold(1, holder)).toMatchObject({ slotId: held.slotId });
      // Another booking's release never frees it; its own does.
      await expect(
        call("releaseSlot", { slotId: held.slotId, bookingId: uuidv7(), idempotencyKey: key() }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(
        await call("releaseSlot", {
          slotId: held.slotId,
          bookingId: holder,
          idempotencyKey: key(),
        }),
      ).toEqual({ slotId: held.slotId, released: true });
      expect(await free(1)).toBe(true);
    });

    it("a booking event that breaks its contract, or one not sent to vendor-service, is retried (then dead-lettered)", async () => {
      expect(await deliver({ ...confirmed(0, uuidv7()), data: { bookingId: "nope" } })).toEqual([
        "retry",
      ]);
      expect(await deliver({ ...confirmed(0, uuidv7()), type: "booking.started" })).toEqual([
        "retry",
      ]);
    });
  },
);
