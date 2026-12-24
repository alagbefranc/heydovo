"use client";

import { Button } from "@astryxdesign/core/Button";
import { type ReactNode, useState } from "react";

import { dropCalls, post } from "../lib/client";
import { type Lang, MESSAGES } from "../lib/i18n";
import { dropImport } from "../lib/import-draft";
import { dropDraft } from "../lib/steps";

/**
 * The portal's one sign-out (POST `/auth/sign-out`, D-167), shared by the menu's row and
 * the button below. This browser is signed out either way; the sign-in page says so honestly when
 * the server could not end the session.
 */
export function useSignOut(lang: Lang): { leaving: boolean; signOut: () => void } {
  const [leaving, setLeaving] = useState(false);
  const signOut = (): void => {
    setLeaving(true);
    dropCalls();
    try {
      // Step 1's kept answers hold a name and an address: not for this browser's next person.
      dropDraft(window.localStorage, "business");
      // A list being added (src/lib/import-draft.ts) is the store's.
      dropImport(window.sessionStorage);
    } catch {
      // Storage refused: nothing was kept there either.
    }
    void post("/auth/sign-out").then((answer) => {
      window.location.assign(`/${lang}/sign-in?r=${answer.ok ? "out" : "out-local"}`);
    });
  };
  return { leaving, signOut };
}

/**
 * "Sign out" as a quiet text button (D-206): on every signed-in screen without the menu
 * (the full-screen set-up steps and their success screens, a page still loading or not loaded),
 * so nobody is ever more than one tap from leaving. GlossGenius keeps "Log out" as a quiet row
 * beside the business (Refero flow 9983); their wizard's bar (9970) holds only the wordmark and X.
 */
export function SignOutButton({
  lang,
  className = "",
}: {
  lang: Lang;
  className?: string;
}): ReactNode {
  const t = MESSAGES[lang];
  const { leaving, signOut } = useSignOut(lang);
  return (
    <Button
      className={`vp-out ${className}`.trim()}
      variant="ghost"
      label={leaving ? t.signingOut : t.signOut}
      isDisabled={leaving}
      onClick={signOut}
    />
  );
}
