/** The summary hash (docs/ALGORITHMS.md §4): sha256 of canonical JSON, lower-case hex. */

/** JSON with every object's keys sorted, so the same summary always gives the same text. */
export function canonicalJson(value: unknown): string {
  const sort = (inner: unknown): unknown => {
    if (Array.isArray(inner)) return inner.map(sort);
    if (inner !== null && typeof inner === "object") {
      return Object.fromEntries(
        Object.entries(inner)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, v]) => [k, sort(v)]),
      );
    }
    return inner;
  };
  return JSON.stringify(sort(value));
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Exactly the fields of §4 (locationId included, as the contract's createDraft note says). */
export interface SummaryFields {
  vendorId: string;
  locationId: string;
  fulfilment: "delivery" | "pickup";
  items: { productId: string; qty: number; unitPriceCents: number }[];
  addressId: string | null;
  deliveryFeeCents: number;
  serviceFeeCents: number;
  taxCents: number;
  totalCents: number;
  paymentPlan: { walletCents: number; linkCents: number };
  /**
   * A PIN plan's card (D-156): a default card changed in the Vault is another summary. Absent for a
   * link plan, so a link plan's hash is what it was before step 6 (`canonicalJson` drops it).
   */
  savedCardId?: string | undefined;
}

export const summaryHash = (fields: SummaryFields): Promise<string> =>
  sha256Hex(canonicalJson(fields));

/** The over-cap extra's own summary (D-022): what a YES to paying the extra must match. */
export const extraSummaryHash = (fields: {
  orderId: string;
  quoteId: string;
  extraCents: number;
  paymentPlan: { walletCents: number; linkCents: number };
}): Promise<string> => sha256Hex(canonicalJson({ part: "delivery_extra", ...fields }));

/** A trades booking's summary (D-138 item 2): what the customer agrees to and confirmation re-checks. */
export const bookingSummaryHash = (fields: {
  vendorId: string;
  serviceId: string;
  slotStart: string;
  slotEnd: string;
  emergency: boolean;
  addressId: string;
  calloutFeeCents: number;
  serviceFeeCents: number;
  taxCents: number;
  totalCents: number;
  paymentPlan: { walletCents: number; linkCents: number };
}): Promise<string> => sha256Hex(canonicalJson({ kind: "booking", ...fields }));
