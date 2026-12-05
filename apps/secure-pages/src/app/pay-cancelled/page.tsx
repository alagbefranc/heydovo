import type { ReactNode } from "react";

import { BothLanguages } from "../../components/BothLanguages";

/**
 * `/l/pay-cancelled`: where Stripe Checkout sends the customer who leaves a payment link without
 * paying (wallet-payments-service's cancel URL). Static: no token, no call, nothing personal. A
 * static segment, so it wins over `[token]` (a token is 43 base64url characters).
 */
export default function PayCancelledPage(): ReactNode {
  return <BothLanguages title="payCancelledTitle" body="payCancelledBody" art="wallet" />;
}
