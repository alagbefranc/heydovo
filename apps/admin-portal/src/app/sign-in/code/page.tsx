import type { ReactNode } from "react";

import { AuthLayout } from "../../../components/AuthLayout";
import { CodeForm } from "../../../components/CodeForm";

export default function CodePage(): ReactNode {
  return (
    <AuthLayout>
      <CodeForm />
    </AuthLayout>
  );
}
