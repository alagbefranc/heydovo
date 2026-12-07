import { uuidv7 } from "../../src/lib/ids";
import type { OrderRow } from "../../src/store";

/** Order rows for the real-database tests (test/pg, test/bindings), dated 2026-12-03. */
const HOME = {
  line1: "100 Main St",
  city: "Winnipeg",
  province: "MB" as const,
  postalCode: "R3C 1A1",
  country: "CA" as const,
};
const SHOP = { ...HOME, line1: "200 Portage Ave", postalCode: "R3C 0B1" };
export const at = (iso: string) => new Date(iso);
export const ref = () => `D${String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0")}`;

export function order(over: Partial<OrderRow> = {}): OrderRow {
  const id = uuidv7();
  return {
    id,
    ref: ref(),
    userId: uuidv7(),
    vendorId: uuidv7(),
    vendorName: "Mama's Kitchen",
    locationId: uuidv7(),
    fulfilment: "delivery",
    status: "DRAFT",
    lines: [
      {
        id: uuidv7(),
        productId: uuidv7(),
        name: "Palm oil",
        qty: 2,
        unitPriceCents: 899,
        taxCategory: "grocery",
        taxCents: 0,
        status: "ok",
      },
      {
        id: uuidv7(),
        productId: uuidv7(),
        name: "Jollof (prepared)",
        qty: 1,
        unitPriceCents: 1_200,
        taxCategory: "prepared_food",
        taxCents: 144,
        status: "ok",
      },
    ],
    totals: {
      itemsSubtotalCents: 2_998,
      itemsTaxCents: 144,
      feesTaxCents: 126,
      taxCents: 270,
      deliveryFeeCents: 799,
      serviceFeeCents: 250,
      totalCents: 4_317,
    },
    deliveryFeeTaxCents: 96,
    commissionBps: 500,
    province: "MB",
    summaryHash: "a".repeat(64),
    summaryShownAt: at("2026-12-03T12:00:00.000Z"),
    paymentPlan: { walletCents: 0, linkCents: 4_317 },
    pointsUsed: 0,
    addressId: uuidv7(),
    dropoff: HOME,
    pickupAddress: SHOP,
    quoteId: uuidv7(),
    quoteFeeCents: 799,
    quoteExpiresAt: at("2026-12-03T12:15:00.000Z"),
    etaAt: at("2026-12-03T12:45:00.000Z"),
    paidByLink: false,
    courierPending: false,
    pickupCodeTries: 0,
    settlements: [],
    idempotencyKey: `draft-${id}`,
    correlationId: uuidv7(),
    createdAt: at("2026-12-03T12:00:00.000Z"),
    updatedAt: at("2026-12-03T12:00:00.000Z"),
    ...over,
  };
}
