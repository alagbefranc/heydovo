/**
 * Sample values that fixtures share. None of them is real data, and the token-shaped ones are
 * deliberately repetitive so no secret scanner mistakes them for a live credential.
 */

/** A valid UUID v7 that differs by its last digits: `id(1)`, `id(2)`… */
export const id = (n: number): string =>
  `0193a5b0-7c3e-7d2a-9f41-${n.toString(16).padStart(12, "0")}`;

// The verified actors (docs/AUTH.md §6). Outside the `as const` object so their arrays stay mutable.
const vendorActor = {
  kind: "vendor" as const,
  id: id(4),
  vendorId: id(2),
  role: "manager" as const,
  locationIds: [id(3)],
  vendorStatus: "approved" as const,
  via: "sms" as const,
};
const portalActor = { ...vendorActor, role: "owner" as const, via: "portal" as const };
const staffActor = {
  kind: "staff" as const,
  id: "3b241101-e2bb-4255-8caf-4136c566a962",
  role: "support" as const,
  via: "admin_portal" as const,
};

export const sample = {
  userId: id(1),
  vendorId: id(2),
  locationId: id(3),
  staffId: id(4),
  orderId: id(5),
  bookingId: id(6),
  productId: id(7),
  addressId: id(8),
  phone: "+14165550121",
  vendorPhone: "+14165550167",
  time: "2026-11-29T15:42:00Z",
  later: "2026-11-29T16:05:00Z",
  date: "2026-11-29",
  correlationId: id(900),
  idempotencyKey: "order-D4821-confirm-1",
  summaryHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  orderRef: "D4821",
  pickupRef: "P5520",
  bookingRef: "B4821",
  pickupCode: "K7P2QX",
  actionCode: "4F9",
  linkToken: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  approvalId: "Zk3Jq8sVb2Lk9XwYt5RzPn",
  buttonToken: "BBBBBBBBBBBBBBBBBBBBBB",
  sessionJwt: "header.payload.signature",
  address: {
    line1: "88 Queen St E",
    city: "Toronto",
    province: "ON",
    postalCode: "M5C 1S6",
    country: "CA",
  },
  point: { lat: 43.6532, lng: -79.3832 },
  totals: {
    itemsSubtotalCents: 2547,
    itemsTaxCents: 0,
    feesTaxCents: 117,
    taxCents: 117,
    deliveryFeeCents: 650,
    serviceFeeCents: 250,
    totalCents: 3564,
  },
  line: { productId: id(7), name: "Garri 2 kg", qty: 2, unitPriceCents: 899 },
  vendorActor,
  portalActor,
  staffActor,
} as const;
