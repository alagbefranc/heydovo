import { headers } from "next/headers";
import type { ReactNode } from "react";

import { SecurePage } from "../../components/SecurePage";
import { localeFromAcceptLanguage } from "../../lib/locale";
import { VAULT_PAGE_HEADER, vaultPageFromHeader } from "../../lib/vault-page";

/**
 * `/l/[token]`. The server renders the same shell for every token; this code never reads, logs or
 * passes on the token: the browser reads it from its own address bar and sends it only in the
 * `x-link-token` header (src/lib/api.ts). Next.js's router payload repeats the path segment in the
 * same `no-store` response (the URL the browser already has); nothing else carries it.
 *
 * The Vault page's flag comes from the header the Worker always sets (src/lib/vault-page.ts);
 * without it (`next dev`, outside the Worker) the Vault page is off.
 */
export default async function LinkPage(): Promise<ReactNode> {
  const requestHeaders = await headers();
  const locale = localeFromAcceptLanguage(requestHeaders.get("accept-language"));
  const vaultPage = vaultPageFromHeader(requestHeaders.get(VAULT_PAGE_HEADER));
  return <SecurePage initialLocale={locale} vaultPage={vaultPage} />;
}
