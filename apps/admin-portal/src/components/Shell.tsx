"use client";

import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { SideNav, SideNavItem } from "@astryxdesign/core/SideNav";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { usePathname } from "next/navigation";
import { type ReactNode, useState } from "react";

import { MENU } from "../lib/menu";
import { WORDS } from "../lib/words";
import { StaffMark } from "./AuthLayout";

/** Line icons in ink, 20 px, decorative: Astryx's set has none for these (as the vendor portal). */
const glyph = (d: string): ReactNode => (
  <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="ap-glyph">
    <path d={d} />
  </svg>
);
const GLYPHS = {
  home: glyph("M3.5 9 10 3.5 16.5 9v6.5a1 1 0 0 1-1 1H12v-5H8v5H4.5a1 1 0 0 1-1-1V9Z"),
};
const LEAVE = glyph("M8 3.5H4.5v13H8M8.5 10h8M13.5 7l3 3-3 3");
const MORE = <Icon icon="menu" aria-hidden />;

/** Who is signed in: a shared desk must be able to see at once that it is someone else. */
const Who = ({ email }: { email: string }): ReactNode => (
  <>
    <Text as="span" color="secondary" className="ap-account__lead">
      {WORDS.signedInAs}
    </Text>
    <Text as="span" weight="semibold" className="ap-account__email">
      {email}
    </Text>
  </>
);

/**
 * The vendor portal's shell (D-208): a white menu floating on the grey page, a drawer behind More
 * in the phone's bottom bar. The menu lists `MENU` and nothing else; Sign out is at its foot, and,
 * while nobody is let in yet, also at the top of the phone's page, so a way out is always in view.
 */
export function Shell({
  email,
  isLeaving,
  onLeave,
  children,
}: {
  /** Undefined until the gateway has let the person in. */
  email: string | undefined;
  isLeaving: boolean;
  onLeave: () => void;
  children: ReactNode;
}): ReactNode {
  const [isOpen, setIsOpen] = useState(false);
  const current = usePathname();
  const leave = isLeaving ? WORDS.signingOut : WORDS.signOut;
  const nav = (
    <SideNav
      className="ap-side"
      aria-label={WORDS.navigation}
      header={
        <div className="ap-side__head">
          <StaffMark />
          {email === undefined ? null : (
            <div className="ap-account">
              <Who email={email} />
            </div>
          )}
        </div>
      }
      footer={
        <div className="ap-side__foot">
          <SideNavItem label={leave} icon={LEAVE} isDisabled={isLeaving} onClick={onLeave} />
        </div>
      }
    >
      {MENU.map(({ id, label, href }) => (
        <SideNavItem
          key={id}
          label={label}
          href={href}
          icon={GLYPHS[id]}
          isSelected={href === current}
        />
      ))}
    </SideNav>
  );
  return (
    <>
      <AppShell
        className="ap-shell"
        variant="wash"
        height="auto"
        sideNav={nav}
        mobileNav={{ hasToggle: false, isOpen, onOpenChange: setIsOpen }}
      >
        <div className="ap-top">
          {email === undefined ? (
            <Button
              className="ap-out"
              variant="ghost"
              label={leave}
              isDisabled={isLeaving}
              onClick={onLeave}
            />
          ) : (
            <div className="ap-top__account">
              <Who email={email} />
            </div>
          )}
          <StaffMark />
        </div>
        {children}
      </AppShell>
      <TabList
        className="ap-bottom"
        aria-label={WORDS.menu}
        value={current}
        onChange={(value) => {
          if (value === "more") setIsOpen(true);
        }}
        layout="fill"
        overflow="visible"
        size="lg"
      >
        {MENU.map(({ id, label, href }) => (
          <Tab
            key={id}
            className="ap-bottom__item"
            value={href}
            label={label}
            icon={GLYPHS[id]}
            href={href}
          />
        ))}
        <Tab
          className="ap-bottom__item"
          value="more"
          label={WORDS.more}
          icon={MORE}
          aria-expanded={isOpen}
        />
      </TabList>
    </>
  );
}
