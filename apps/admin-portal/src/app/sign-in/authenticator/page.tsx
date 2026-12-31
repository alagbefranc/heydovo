import type { ReactNode } from "react";

import { AuthLayout } from "../../../components/AuthLayout";
import { EnrolForm } from "../../../components/EnrolForm";

export default function AuthenticatorPage(): ReactNode {
  return (
    <AuthLayout>
      <EnrolForm />
    </AuthLayout>
  );
}
