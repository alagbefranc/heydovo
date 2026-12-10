import type { ReactNode } from "react";

import { AuthLayout } from "../../../../components/AuthLayout";
import { EnrolForm } from "../../../../components/EnrolForm";
import type { Lang } from "../../../../lib/i18n";

/**
 * Setting up the authenticator app, after the emailed code (or a sign-in to an account that has
 * none yet); the Worker sends anyone else to sign-in.
 */
export default async function AuthenticatorPage({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return (
    <AuthLayout lang={lang} page="sign-up/authenticator">
      <EnrolForm lang={lang} />
    </AuthLayout>
  );
}
