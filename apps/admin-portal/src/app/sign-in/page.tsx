import { cookies } from "next/headers";
import type { ReactNode } from "react";

import { AuthLayout } from "../../components/AuthLayout";
import { SignInForm } from "../../components/SignInForm";
import { noticeText } from "../../lib/words";
import { COOKIES } from "../../worker/session";

/**
 * The email, then the password and the human check. Why it shows ("You're signed out.") comes only
 * from the cookie this Worker set when it did it: a word in the address could be anyone's.
 */
export default async function SignInPage(): Promise<ReactNode> {
  const said = (await cookies()).get(COOKIES.said)?.value;
  const isLocked = said === "codes";
  return (
    <AuthLayout>
      <SignInForm notice={isLocked ? undefined : noticeText(said)} isLocked={isLocked} />
    </AuthLayout>
  );
}
