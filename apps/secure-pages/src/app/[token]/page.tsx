import { headers } from "next/headers";
import type { ReactNode } from "react";

import { SecurePage } from "../../components/SecurePage";
import { localeFromAcceptLanguage } from "../../lib/locale";

/**
 * `/l/[token]`. The server renders the same shell for every token; this code never reads, logs or
 * passes on the token: the browser reads it from its own address bar and sends it only in the
 * `x-link-token` header (src/lib/api.ts). Next.js's router payload repeats the path segment in the
 * same `no-store` response (the URL the browser already has); nothing else carries it.
 */
export default async function LinkPage(): Promise<ReactNode> {
  const locale = localeFromAcceptLanguage((await headers()).get("accept-language"));
  return <SecurePage initialLocale={locale} />;
}
