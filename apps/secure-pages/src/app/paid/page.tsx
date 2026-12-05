import type { ReactNode } from "react";

import { BothLanguages } from "../../components/BothLanguages";

/**
 * `/l/paid`: where Stripe Checkout sends the customer after paying a payment link
 * (wallet-payments-service's success URL). Static: no token, no call, nothing personal. Anyone can
 * open this address, so it confirms nothing about an order; the confirmation is Dovo's text, sent
 * once Stripe's webhook reaches wallet-payments-service. A static segment, so it wins over
 * `[token]` (a token is 43 base64url characters, src/lib/flow.ts; "paid" never is one).
 */
export default function PaidPage(): ReactNode {
  return <BothLanguages title="paidTitle" body="paidBody" art="approve" />;
}
