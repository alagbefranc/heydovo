import type { ReactNode } from "react";

import { AuthLayout } from "../../../../components/AuthLayout";
import { CodeForm } from "../../../../components/CodeForm";
import type { Lang } from "../../../../lib/i18n";

/** The authenticator code (TOTP), after the password step; the Worker sends anyone else back. */
export default async function TwoStepPage({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return (
    <AuthLayout lang={lang} page="sign-in/2fa">
      <CodeForm lang={lang} />
    </AuthLayout>
  );
}
