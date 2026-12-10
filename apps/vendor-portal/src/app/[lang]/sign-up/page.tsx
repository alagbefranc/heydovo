import type { ReactNode } from "react";

import { AuthLayout } from "../../../components/AuthLayout";
import { SignUpForm } from "../../../components/SignUpForm";
import type { Lang } from "../../../lib/i18n";

/** Sign-up (D-023, D-203): the email, a password, the emailed code; then the authenticator page. */
export default async function SignUpPage({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const lang = (await params).lang as Lang;
  return (
    <AuthLayout lang={lang} page="sign-up">
      <SignUpForm lang={lang} />
    </AuthLayout>
  );
}
