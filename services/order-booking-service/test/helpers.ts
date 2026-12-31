import {
  authSecurityEvents,
  authSecurityMethods,
  catalogueQuotesMethods,
  deliveryServiceMethods,
  Settings,
  userServiceMethods,
  vendorServiceMethods,
  walletPaymentsMethods,
} from "@heydovo/contracts";
import type { Address, Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import type { z } from "zod";

import { kvAlerter } from "../src/alerts";
import { CLIENT_METHODS } from "../src/deps";
import type { Deps } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import type { OrderRow } from "../src/store";
import { createMemoryStore } from "./memory-store";

export const meta = () => ({ correlationId: uuidv7() });
export const key = (label = "k") => `${label}-${uuidv7()}`;
export function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

export const START = Date.parse("2026-12-03T12:00:00.000Z");
export const MINUTE = 60_000;

export const USER = "00000000-0000-7000-8000-0000000000a1";
export const OTHER_USER = "00000000-0000-7000-8000-0000000000a2";
export const VENDOR = "00000000-0000-7000-8000-0000000000b1";
export const LOCATION = "00000000-0000-7000-8000-0000000000b2";
export const OTHER_LOCATION = "00000000-0000-7000-8000-0000000000b3";
export const ADDRESS_ID = "00000000-0000-7000-8000-0000000000c1";
export const PALM = "00000000-0000-7000-8000-0000000000d1";
export const YAM = "00000000-0000-7000-8000-0000000000d2";
export const PLANTAIN = "00000000-0000-7000-8000-0000000000d3";
export const STAFF_A = "00000000-0000-7000-8000-0000000000e1";
export const STAFF_B = "00000000-0000-7000-8000-0000000000e2";
export const APPROVAL = "AAAAAAAAAAAAAAAAAAAAAA";

const STORE_ADDRESS: Address = {
  line1: "200 Portage Ave",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 0B1",
  country: "CA",
};
export const HOME: Address = {
  line1: "100 Main St",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 1A1",
  country: "CA",
};

/** Manitoba-like test rates in bps: groceries 0, prepared food and a trade's call-out 12%, fees 12%. */
export const RATES = {
  items: { grocery: 0, prepared_food: 1_200, trade_service: 1_200 },
  fees: 1_200,
};
/** A trade's service (catalogue-quotes' getService) and its one free slot, two days on. */
export const SERVICE = "00000000-0000-7000-8000-0000000000f6";
export const SLOT = { startsAt: "2026-12-05T15:00:00.000Z", endsAt: "2026-12-05T17:00:00.000Z" };

export const staff = (
  id = STAFF_A,
  via: "portal" | "sms" | "rcs" | "whatsapp" | "link" = "portal",
  vendorStatus: "approved" | "paused" | "closed" | "applied" = "approved",
) => ({
  kind: "vendor" as const,
  id,
  vendorId: VENDOR,
  role: "staff" as const,
  locationIds: [LOCATION],
  vendorStatus,
  via,
});

/** The methods `control.fails` can make fail. */
type Failing = "refund" | "release" | "capture" | "compensateVendor" | "quote" | "book" | "cancel";

/** Everything the handlers need, in memory, with typed fakes of the services they call. */
export function setup() {
  let clock = START;
  const now = () => clock;
  const memory = createMemoryStore(now);
  const lines: string[] = [];
  const control = {
    products: new Map([
      [PALM, { priceCents: 899, inStock: true, taxCategory: "grocery", name: "Palm oil 1L" }],
      [YAM, { priceCents: 1_250, inStock: true, taxCategory: "grocery", name: "Puna yam" }],
      [
        PLANTAIN,
        { priceCents: 199, inStock: true, taxCategory: "prepared_food", name: "Plantain chips" },
      ],
    ]),
    /** Courier fees, one per quote asked; the last repeats. */
    quotes: [800] as number[],
    allowance: { walletApprovals: "allowed" } as {
      walletApprovals: "allowed" | "capped" | "blocked";
      remainingCents?: number;
    },
    /** The Vault's default card (the wallet's getDefaultCard); undefined: none saved. */
    card: { cardId: "00000000-0000-7000-8000-0000000000c7", brand: "visa", last4: "4242" } as
      { cardId: string; brand: string; last4: string } | undefined,
    /** The wallet's card read fails (UNAVAILABLE). */
    cardFails: false,
    /** auth-security refuses every link (a remote failure). */
    authFails: false,
    /** auth-security's consumeSecureLinks is down (UNAVAILABLE). */
    consumeFails: false,
    /** The wallet refuses every capture with this code (CONFLICT: refused for good). */
    captureRefusal: undefined as string | undefined,
    /** Runs as the wallet takes a capture (another caller acting meanwhile). */
    onCapture: undefined as (() => void) | undefined,
    /** How long the wallet's payment links live. */
    linkMinutes: 30,
    /** The wallet refuses every payment link with this code (D-152: LINK_EXPIRED). */
    linkRefusal: undefined as string | undefined,
    /** Runs as the wallet answers a payment link (another call acting meanwhile). */
    onLink: undefined as (() => void) | undefined,
    vendorStatus: "approved" as "approved" | "paused",
    /** "service": the vendor is a trade (bookings). */
    vendorKind: "product" as "product" | "service",
    paused: false,
    /** The customer's profile at user-service (made-up 555 number). */
    profile: { firstName: "Ada", phoneE164: "+12045550123" } as {
      firstName?: string;
      phoneE164?: string;
    },
    /** The store's display name and public phone at vendor-service (made-up 555 number). */
    storeContact: { storeName: "Mama's Kitchen", storePhone: "+12045550100" } as
      { storeName: string; storePhone: string } | undefined,
    /** The trade's free slots (getAvailability). */
    availability: [SLOT] as { startsAt: string; endsAt: string }[],
    /** vendor-service's id of the slot `holdSlot` holds. */
    slotId: "00000000-0000-7000-8000-0000000000f7",
    /** vendor-service refuses `holdSlot` with this code (SLOT_TAKEN, UNAVAILABLE, …). */
    holdRefusal: undefined as string | undefined,
    /** vendor-service refuses `releaseSlot` with this code (NOT_FOUND, UNAVAILABLE). */
    releaseRefusal: undefined as string | undefined,
    /** The wallet or delivery-service answers this method with this code, every time. */
    fails: {} as Partial<Record<Failing, string>>,
    /** ops-monitor's KV refuses every write. */
    kvFails: false,
  };
  /** As the wallet or delivery-service would: `control.fails`' code for the method, if any. */
  const answer = (method: Failing) => {
    const code = control.fails[method];
    if (code !== undefined) throw fakeError(code as never);
  };
  /** The records written for staff in ops-monitor's KV (src/alerts.ts). */
  const alerts: { key: string; record: Record<string, unknown>; ttl: number | undefined }[] = [];
  let quoteN = 0;
  const nextFee = () => must(control.quotes[Math.min(quoteN++, control.quotes.length - 1)]);
  const iso = (ms: number) => new Date(ms).toISOString();

  const wallet = createFake(walletPaymentsMethods, {
    hold: (input) => ({ holdId: uuidv7(now()) + (input.part === "delivery_extra" ? "" : "") }),
    capture: (input) => {
      answer("capture");
      control.onCapture?.();
      if (control.captureRefusal !== undefined) throw fakeError(control.captureRefusal as never);
      return { holdId: input.holdId, capturedCents: 1 };
    },
    release: (input) => {
      answer("release");
      return { holdId: input.holdId, releasedCents: input.amountCents ?? 0 };
    },
    createPaymentLink: () => {
      control.onLink?.();
      if (control.linkRefusal !== undefined) throw fakeError(control.linkRefusal as never);
      return {
        url: "https://pay.example.test/l/abc",
        expiresAt: iso(now() + control.linkMinutes * MINUTE),
      };
    },
    refund: (input) => {
      answer("refund");
      return {
        refundId: uuidv7(now()),
        refundedCents: input.amountCents,
        destination: "card" as const,
      };
    },
    compensateVendor: (input) => {
      answer("compensateVendor");
      return { compensationId: uuidv7(now()), amountCents: input.amountCents };
    },
  });
  const auth = createFake(authSecurityMethods, {
    createSecureLink: () => {
      if (control.authFails) throw fakeError("FORBIDDEN");
      return {
        linkId: uuidv7(now()),
        url: "https://pay.example.test/p/xyz",
        expiresAt: iso(now() + 10 * MINUTE),
      };
    },
    getSpendAllowance: () => control.allowance,
    consumeSecureLinks: () => {
      if (control.consumeFails) throw fakeError("UNAVAILABLE");
      return { consumed: 1 };
    },
  });
  const catalogue = createFake(catalogueQuotesMethods, {
    getService: (input) => {
      if (input.serviceId !== SERVICE) throw fakeError("NOT_FOUND");
      return {
        serviceId: SERVICE,
        vendorId: VENDOR,
        name: "Leak repair",
        calloutFeeCents: 9_900,
        emergencyCalloutFeeCents: null,
        vendorApproved: true,
      };
    },
    getProducts: (input) => ({
      items: input.ids.flatMap((id) => {
        const p = control.products.get(id);
        return p === undefined
          ? []
          : [{ productId: id, vendorId: VENDOR, locationId: LOCATION, active: true, ...p }];
      }),
    }),
  });
  const delivery = createFake(deliveryServiceMethods, {
    quote: () => {
      answer("quote");
      return {
        best: {
          quoteId: uuidv7(now()),
          provider: "uber_direct" as const,
          feeCents: nextFee(),
          etaAt: iso(now() + 40 * MINUTE),
          expiresAt: iso(now() + 15 * MINUTE),
        },
        alternatives: [],
      };
    },
    // As delivery-service: without the courier's details nothing is booked (D-128 item 1).
    book: (input) => {
      if (input.courier === undefined) throw fakeError("UNAVAILABLE");
      answer("book");
      return {
        deliveryId: uuidv7(now()),
        provider: "uber_direct" as const,
        feeCents: must(control.quotes.at(-1)),
        status: "created" as const,
        trackingUrl: `https://track.example.test/${input.orderId}`,
      };
    },
    cancel: () => {
      answer("cancel");
      return { ok: true as const };
    },
  });
  const vendors = createFake(vendorServiceMethods, {
    getVendor: () => ({
      vendorId: VENDOR,
      kind: control.vendorKind,
      legalName: "Mama's Kitchen Ltd",
      displayName: "Mama's Kitchen",
      status: control.vendorStatus,
      categories: [],
      ratingCount: 0,
      locations: [
        {
          locationId: LOCATION,
          address: STORE_ADDRESS,
          point: { lat: 49.89, lng: -97.14 },
          timezone: "America/Winnipeg",
          pickupEnabled: true,
          deliveryEnabled: true,
          selfDeliveryEnabled: false,
          deliveryRadiusM: 10_000,
          pickupHoldMinutes: 120,
          paused: control.paused,
          hours: [],
          closures: [],
        },
      ],
      documents: [],
      createdAt: iso(START - 86_400_000),
    }),
    getAvailability: (input) => ({ vendorId: input.vendorId, slots: control.availability }),
    holdSlot: () => {
      if (control.holdRefusal !== undefined) throw fakeError(control.holdRefusal as never);
      return { slotId: control.slotId, holdExpiresAt: iso(now() + 35 * MINUTE) };
    },
    releaseSlot: (input) => {
      if (control.releaseRefusal !== undefined) throw fakeError(control.releaseRefusal as never);
      return { slotId: input.slotId, released: true as const };
    },
  });
  // user-service's OrderBookingApi (D-131 item 1, D-133): NOT_FOUND as it answers for an address
  // not the customer's, and for a customer with no phone.
  const users = createFake(userServiceMethods, {
    getDeliveryAddress: (input) => {
      if (input.addressId !== ADDRESS_ID) throw fakeError("NOT_FOUND");
      return { ...HOME, point: { lat: 49.8951, lng: -97.1384 } };
    },
    getCourierContact: () => {
      const { firstName, phoneE164 } = control.profile;
      if (phoneE164 === undefined) throw fakeError("NOT_FOUND");
      return { ...(firstName === undefined ? {} : { firstName }), phoneE164 };
    },
  });
  const client = (
    fake: { stub: never },
    methods: Record<string, never>,
    names: readonly string[],
  ) =>
    createRpcClient(methods as never, fake.stub, {
      caller: "order-booking-service",
      methods: names,
      sleep: () => Promise.resolve(),
    });

  const logger: Deps["logger"] = (correlationId) =>
    createLogger({ service: "order-booking-service", correlationId, sink: (l) => lines.push(l) });
  const kv = {
    put: (name: string, value: string, options?: { expirationTtl?: number }) => {
      if (control.kvFails) return Promise.reject(new Error("KV is down"));
      alerts.push({
        key: name,
        record: JSON.parse(value) as Record<string, unknown>,
        ttl: options?.expirationTtl,
      });
      return Promise.resolve();
    },
  } as unknown as KVNamespace;

  const deps: Deps = {
    store: memory.store,
    now,
    logger,
    alert: kvAlerter(kv, now, logger),
    clients: {
      wallet: client(wallet as never, walletPaymentsMethods as never, CLIENT_METHODS.wallet),
      auth: client(auth as never, authSecurityMethods as never, CLIENT_METHODS.auth),
      catalogue: client(
        catalogue as never,
        catalogueQuotesMethods as never,
        CLIENT_METHODS.catalogue,
      ),
      delivery: client(delivery as never, deliveryServiceMethods as never, CLIENT_METHODS.delivery),
      vendors: client(vendors as never, vendorServiceMethods as never, CLIENT_METHODS.vendors),
      users: client(users as never, userServiceMethods as never, CLIENT_METHODS.users),
    },
    vault: {
      defaultCard: () =>
        control.cardFails
          ? Promise.reject(new Error("the wallet cannot say"))
          : Promise.resolve(control.card),
    },
    // Off, as everywhere today (the owner, 2026-12-07); a points test turns it on.
    pointsEnabled: false,
    bookingsLifecycle: true,
    // Off, as everywhere today; test/no-courier.test.ts turns it on.
    noCourierOffer: false,
    settings: () => Promise.resolve(Settings.parse({})),
    taxRates: () => Promise.resolve(RATES),
    storeContact: () => Promise.resolve(control.storeContact),
    // Made up for the tests; a real one is a Worker secret.
    pickupAttemptKey: "test-only-pickup-attempt-key-not-a-secret",
  };
  const h = createHandlers(deps) as unknown as Record<
    string,
    (input: unknown, meta: unknown) => Promise<never>
  > &
    ReturnType<typeof createHandlers>;

  const t = {
    h,
    deps,
    memory,
    lines,
    alerts,
    control,
    fakes: { wallet, auth, catalogue, delivery, vendors, users },
    advance: (ms: number) => {
      clock += ms;
    },
    now,
    order: (id: string): OrderRow => must(memory.state.orders.find((o) => o.id === id)),
    events: (type: string) => memory.state.events.filter((e) => e.type === type),
    calls: (fake: { calls: readonly { method: string; input: unknown }[] }, method: string) =>
      fake.calls.filter((c) => c.method === method).map((c) => c.input as Record<string, unknown>),
    /** An event from another service, as its envelope arrives on the queue. */
    deliver: async <Type extends string, Data extends z.ZodType>(
      def: EventDef<Type, Data>,
      data: z.input<Data>,
      envelope?: Envelope,
    ): Promise<{ envelope: Envelope; outcome: unknown }> => {
      const e =
        envelope ??
        buildEnvelope(
          def,
          { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
          now,
        );
      return { envelope: e, outcome: await h.handleEvent(JSON.parse(JSON.stringify(e))) };
    },
  };
  return t;
}

export type T = ReturnType<typeof setup>;

export interface DraftOut {
  draftId: string;
  ref: string;
  status: string;
  summaryHash: string;
  totals: { totalCents: number; deliveryFeeCents: number; itemsSubtotalCents: number };
  paymentPlan: { walletCents: number; linkCents: number };
  savedCard?: { brand: string; last4: string };
}

export async function draft(
  t: T,
  options: {
    fulfilment?: "delivery" | "pickup";
    items?: { productId: string; qty: number }[];
  } = {},
): Promise<DraftOut> {
  const fulfilment = options.fulfilment ?? "delivery";
  return (await t.h.createDraft(
    {
      userId: USER,
      vendorId: VENDOR,
      items: options.items ?? [
        { productId: PALM, qty: 2 },
        { productId: PLANTAIN, qty: 1 },
      ],
      fulfilment,
      ...(fulfilment === "delivery"
        ? { addressId: ADDRESS_ID, deliveryQuoteId: "00000000-0000-7000-8000-0000000000f1" }
        : {}),
      idempotencyKey: key("draft"),
    },
    meta(),
  )) as DraftOut;
}

/** A trade's booking drafted for the free slot (D-138 item 2): SUMMARY_SHOWN, by payment link. */
export async function bookingDraft(t: T, slot = SLOT): Promise<DraftOut> {
  t.control.vendorKind = "service";
  t.control.availability = [slot];
  return (await t.h.createBookingDraft(
    {
      userId: USER,
      vendorId: VENDOR,
      serviceId: SERVICE,
      slotStart: slot.startsAt,
      slotEnd: slot.endsAt,
      emergency: false,
      addressId: ADDRESS_ID,
      idempotencyKey: key("booking"),
    },
    meta(),
  )) as DraftOut;
}

/** A draft confirmed with the PIN (a hold on a saved card): CONFIRMED. */
export async function confirmed(
  t: T,
  options: { fulfilment?: "delivery" | "pickup" } = {},
): Promise<DraftOut> {
  const d = await draft(t, options);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("confirm") },
    meta(),
  );
  await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
  return d;
}

/**
 * auth-security's `pin.verified` for an order. `approved`: the card chosen on the approve page and
 * the points (D-156); by default the Vault's card, as the page always sends one since D-156's owner
 * amendment.
 */
export const pinVerified = (
  t: T,
  orderId: string,
  amountCents: number,
  summaryHash: string,
  approved: { savedCardId?: string; pointsUsed?: number } = {
    savedCardId: "00000000-0000-7000-8000-0000000000c7",
  },
) =>
  t.deliver(authSecurityEvents["pin.verified"], {
    userId: USER,
    linkId: uuidv7(t.now()),
    approvalId: APPROVAL,
    refType: "order",
    refId: orderId,
    amountCents,
    summaryHash,
    ...approved,
  });

/** A draft confirmed with the PIN, on `approved`'s card and points: CONFIRMED. */
export async function confirmedWith(
  t: T,
  approved: { savedCardId?: string; pointsUsed?: number },
  options: { fulfilment?: "delivery" | "pickup" } = {},
): Promise<DraftOut> {
  const d = await draft(t, options);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("confirm") },
    meta(),
  );
  const points = approved.pointsUsed ?? 0;
  await pinVerified(t, d.draftId, d.totals.totalCents - points * 100, d.summaryHash, approved);
  return d;
}

/** Accepted by staff A through the portal: PREPARING. */
export async function preparing(t: T, options: { fulfilment?: "delivery" | "pickup" } = {}) {
  const d = await confirmed(t, options);
  await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key("accept") }, meta());
  return d;
}

/** Ready: a pickup order with its code (taken from `order.ready`), a delivery order at READY. */
export async function ready(t: T, options: { fulfilment?: "delivery" | "pickup" } = {}) {
  const d = await preparing(t, options);
  await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
  const event = must(t.events("order.ready").at(-1));
  return { ...d, pickupCode: (event.data as { pickupCode?: string }).pickupCode };
}

export async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string; details?: unknown }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; details?: unknown };
  }
  throw new Error("expected a refusal");
}

export interface Booked {
  deliveryId: string;
}
type BookCall = (input: unknown, meta: unknown) => Promise<Booked>;

/**
 * `book` as delivery-service keeps it: one courier and one answer for a key, however often it is
 * asked. `between` runs once that courier is booked and before its answer goes back; what it throws
 * is what the caller gets instead. `keys`: every key asked for; `kept`: the couriers booked.
 */
export function keepingAnswers(
  t: T,
  between: (booked: Booked, asked: number) => unknown = () => 0,
) {
  const stub = t.fakes.delivery.stub as unknown as Record<string, BookCall>;
  const real = must(stub["book"]);
  const kept = new Map<string, Booked>();
  const keys: string[] = [];
  stub["book"] = async (input, m) => {
    const { idempotencyKey } = input as { idempotencyKey: string };
    keys.push(idempotencyKey);
    const booked = kept.get(idempotencyKey) ?? (await real(input, m));
    kept.set(idempotencyKey, booked);
    await between(booked, keys.length);
    return booked;
  };
  return { keys, courier: () => must([...kept.values()][0]).deliveryId, kept };
}
