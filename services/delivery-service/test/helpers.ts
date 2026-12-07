import type { Address, EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { Deps } from "../src/deps";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import type {
  CourierDetails,
  CreateRequest,
  DeliveryProvider,
  ProviderDelivery,
  ProviderQuote,
  QuoteRequest,
} from "../src/provider";
import { createMemoryStore } from "./memory-store";

export const START = Date.parse("2026-12-03T12:00:00.000Z");
export const MINUTE = 60_000;

export const meta = () => ({ correlationId: uuidv7() });
export const key = (label = "k") => `${label}-${uuidv7()}`;

export const PICKUP: Address = {
  line1: "100 Main St",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 1A1",
  country: "CA",
  point: { lat: 49.8951, lng: -97.1384 },
};

export const DROPOFF: Address = {
  line1: "200 Broadway",
  line2: "Unit 4",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 0R8",
  country: "CA",
  point: { lat: 49.889, lng: -97.142 },
  notes: "Leave at door",
};

/** `book`'s `courier` field, as order-booking fills it at `order.ready` (D-128 item 1). */
export const COURIER = {
  storeName: "Corner Grocer",
  storePhone: "+12045550100",
  customerFirstName: "Ana",
  customerPhone: "+12045550142",
  items: [{ name: "Groceries", quantity: 3 }],
};

/** The same details as the provider receives them. */
export const COURIER_DETAILS: CourierDetails = {
  pickupContact: { name: "Corner Grocer", phoneE164: "+12045550100" },
  dropoffContact: { firstName: "Ana", phoneE164: "+12045550142" },
  items: [{ name: "Groceries", quantity: 3 }],
};

export const QUOTE_INPUT = {
  pickup: PICKUP,
  dropoff: DROPOFF,
  orderValueCents: 4_250,
  readyAt: "2026-12-03T12:10:00.000Z",
};

type Answer<T> = T | Error | (() => Promise<T>);

/** A provider whose answers a test sets; records what it was asked. */
export function fakeProvider() {
  const calls = {
    quote: [] as QuoteRequest[],
    create: [] as CreateRequest[],
    cancel: [] as string[],
    get: [] as string[],
  };
  const control: {
    quote: Answer<ProviderQuote>;
    create: Answer<ProviderDelivery>;
    cancel: Answer<undefined>;
    get: Answer<ProviderDelivery>;
  } = {
    quote: {
      providerQuoteId: "dqt_fake1",
      feeCents: 799,
      etaAt: new Date(START + 45 * MINUTE),
      expiresAt: new Date(START + 15 * MINUTE),
    },
    create: {
      providerDeliveryId: "del_fake1",
      status: "created",
      feeCents: 812,
      etaAt: new Date(START + 50 * MINUTE),
      trackingUrl: "https://direct-order.uber.com/orders/fake",
    },
    cancel: undefined,
    get: new Error("get not set by this test"),
  };
  const answer = <T>(value: Answer<T>): Promise<T> =>
    value instanceof Error
      ? Promise.reject(value)
      : typeof value === "function"
        ? (value as () => Promise<T>)()
        : Promise.resolve(value);
  const provider: DeliveryProvider = {
    name: "uber_direct",
    quote: (request) => {
      calls.quote.push(request);
      return answer(control.quote);
    },
    create: (request) => {
      calls.create.push(request);
      return answer(control.create);
    },
    cancel: async (id) => {
      calls.cancel.push(id);
      await answer(control.cancel);
    },
    get: (id) => {
      calls.get.push(id);
      return answer(control.get);
    },
  };
  return { provider, calls, control };
}

/** Everything the handlers need, in memory, with fakes that record what they were asked. */
export function setup() {
  let clock = START;
  const now = () => clock;
  const memory = createMemoryStore();
  const lines: string[] = [];
  const uber = fakeProvider();
  const control = {
    tolerance: 15 as number | Error,
    verified: true,
  };
  const deps: Deps = {
    store: memory.store,
    now,
    logger: (correlationId) =>
      createLogger({ service: "delivery-service", correlationId, sink: (l) => lines.push(l) }),
    providers: { uber_direct: uber.provider },
    quoteTimeoutMs: 50,
    etaToleranceMin: () =>
      control.tolerance instanceof Error
        ? Promise.reject(control.tolerance)
        : Promise.resolve(control.tolerance),
    verifyWebhook: () => Promise.resolve(control.verified),
  };
  const h = createHandlers(deps);
  return {
    h,
    deps,
    memory,
    lines,
    uber,
    control,
    advance: (ms: number) => {
      clock += ms;
    },
    events: (type: string) => memory.state.events.filter((e) => e.type === type),
    /** An event from another service, as its envelope arrives on the queue. */
    deliver: async <Type extends string, Data extends z.ZodType>(
      def: EventDef<Type, Data>,
      data: z.input<Data>,
    ) => {
      const envelope = buildEnvelope(
        def,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
        now,
      );
      return { envelope, outcome: await h.handleEvent(JSON.parse(JSON.stringify(envelope))) };
    },
  };
}

export type Setup = ReturnType<typeof setup>;

export interface QuoteOut {
  best: { quoteId: string; feeCents: number; etaAt: string; expiresAt: string; provider: string };
  alternatives: QuoteOut["best"][];
}

export const getQuote = async (t: Setup) => (await t.h.quote(QUOTE_INPUT, meta())) as QuoteOut;

export interface BookOut {
  deliveryId: string;
  feeCents: number;
  status: string;
  provider: string;
  etaAt?: string;
  trackingUrl?: string;
}

/** A quote, then a booking of it for a new order. */
export async function booked(t: Setup) {
  const q = await getQuote(t);
  const orderId = uuidv7();
  const out = (await t.h.book(
    { orderId, quoteId: q.best.quoteId, idempotencyKey: key("book"), courier: COURIER },
    meta(),
  )) as BookOut;
  return { ...out, orderId, quoteId: q.best.quoteId };
}
