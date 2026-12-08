import type { ReactNode } from "react";

import { AuthLayout } from "../../../components/AuthLayout";
import { SignInForm } from "../../../components/SignInForm";
import { type Lang, noticeText } from "../../../lib/i18n";

/** (a) the email, then (b) the password + Turnstile (docs/AUTH.md §3). `?r=` says why it shows. */
export default async function SignInPage({
  params,
  searchParams,
}: {
  params: Promise<{ lang: string }>;
  searchParams: Promise<{ r?: string | string[] }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  const r = (await searchParams).r;
  const reason = typeof r === "string" ? r : undefined;
  // Five wrong codes get their own locked-out panel; the other reasons a line above the email.
  const locked = reason === "codes";
  const notice = locked ? undefined : noticeText(lang, reason);
  return (
    <AuthLayout lang={lang} page="sign-in">
      <SignInForm lang={lang} notice={notice} locked={locked} />
    </AuthLayout>
  );
}
