import { Text } from "@astryxdesign/core/Text";
import { Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { WORDS } from "../lib/words";

/** The wordmark, and which of Hey Dovo's sites this is: it must not pass for the stores' one. */
export function StaffMark(): ReactNode {
  return (
    <span className="ap-mark">
      <a className="ap-home" href="/">
        <Wordmark />
      </a>
      <Text as="span" className="ap-mark__staff">
        {WORDS.staff}
      </Text>
    </span>
  );
}

/**
 * The frame of every screen before the portal itself: the vendor portal's sign-in column on white,
 * without its people photos (this is a tool for a few colleagues, not a shop window).
 */
export function AuthLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="ap-auth">
      <a className="ap-skip" href="#main">
        {WORDS.skip}
      </a>
      <header className="ap-auth__bar">
        <StaffMark />
      </header>
      <main className="ap-auth__main" id="main">
        <div className="ap-auth__col">{children}</div>
      </main>
    </div>
  );
}
