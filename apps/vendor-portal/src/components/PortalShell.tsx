"use client";

import { AppShell } from "@astryxdesign/core/AppShell";
import { Badge } from "@astryxdesign/core/Badge";
import { Icon } from "@astryxdesign/core/Icon";
import { SideNav, SideNavItem } from "@astryxdesign/core/SideNav";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { Wordmark } from "@heydovo/ui";
import { type ReactNode, useState } from "react";

import { doorOf, doorText } from "../lib/home";
import { type Lang, MESSAGES, SUPPORT_EMAIL } from "../lib/i18n";
import { ORDERS_TEXT } from "../lib/orders-i18n";
import type { Portal } from "../lib/setup";
import type { StoreSummary } from "../lib/vendor";
import { SignOutButton, useSignOut } from "./SignOut";

/** The store in the menu: its name, and whether it is taking orders now, in words. */
export interface Account {
  name: string;
  open: boolean;
  state: string;
}

export function accountOf(lang: Lang, store: StoreSummary, now: number): Account {
  const door = doorOf(store, now);
  return { name: store.name, open: door.kind === "open", state: doorText(door, lang) };
}

/**
 * Line icons in ink (currentColor), 20 px, decorative: Astryx's set has no home, orders or help
 * glyph (D-180 amendment: simple outline glyphs in the nav). More is Astryx's own "menu" icon.
 */
const glyph = (d: string): ReactNode => (
  <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="vp-glyph">
    <path d={d} />
  </svg>
);
const HOME = glyph("M3.5 9 10 3.5 16.5 9v6.5a1 1 0 0 1-1 1H12v-5H8v5H4.5a1 1 0 0 1-1-1V9Z");
const MAIN = glyph("M4.5 7h11l-.8 9.5H5.3L4.5 7ZM7.5 7V5.8a2.5 2.5 0 0 1 5 0V7");
const HELP = glyph(
  "M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM8 8a2 2 0 1 1 2.9 1.800c-.6.3-.9.7-.9 1.4M10 13.6v.1",
);
const LEAVE = glyph("M8 3.5H4.5v13H8M8.5 10h8M13.5 7l3 3-3 3");
const MORE = <Icon icon="menu" aria-hidden />;

/**
 * The app shell (D-208, Understory's dashboard): a white menu floating on the grey page, the
 * wordmark and the store's card on top, then only the pages that exist (Home and the niche's main
 * item, Orders, Jobs or Calendar: disabled until it can open), Help and Sign out at the foot. The
 * main item counts what waits to be accepted. On the phone the menu is a drawer behind More in the
 * bottom bar, and the store's name heads the page; until a store is read, "Sign out" stands there
 * instead, so there is always a way out in view (D-206).
 */
export function PortalShell({
  lang,
  account,
  menu,
  mainHref,
  waiting = 0,
  current = "home",
  children,
}: {
  lang: Lang;
  account: Account | undefined;
  /** The niche's main menu item (Orders before the answer). */
  menu: Portal["menu"];
  /** Where the main item goes once its page can open (D-198); undefined keeps it disabled. */
  mainHref?: string | undefined;
  /** New orders waiting for the store. */
  waiting?: number;
  /** The page showing: Home or the main item's. */
  current?: "home" | "main";
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  const { leaving, signOut } = useSignOut(lang);
  const [menuOpen, setMenuOpen] = useState(false);
  const home = `/${lang}`;
  const main = t[menu ?? "navOrders"];
  const count =
    waiting === 0 ? undefined : (
      <Badge
        className="vp-count"
        label={
          <>
            {waiting}
            <VisuallyHidden>{` ${ORDERS_TEXT[lang].countSuffix}`}</VisuallyHidden>
          </>
        }
      />
    );

  const nav = (
    <SideNav
      className="vp-side"
      aria-label={t.navLabel}
      header={
        <div className="vp-side__head">
          <a className="vp-home" href={home}>
            <Wordmark />
          </a>
          {account === undefined ? null : (
            <div className="vp-store">
              <StoreLine account={account} />
            </div>
          )}
        </div>
      }
      footer={
        <div className="vp-side__foot">
          <SideNavItem label={t.help} href={`mailto:${SUPPORT_EMAIL}`} icon={HELP} />
          <SideNavItem
            label={leaving ? t.signingOut : t.signOut}
            icon={LEAVE}
            isDisabled={leaving}
            onClick={signOut}
          />
        </div>
      }
    >
      <SideNavItem label={t.navHome} href={home} icon={HOME} isSelected={current === "home"} />
      {mainHref === undefined ? (
        <SideNavItem label={main} icon={MAIN} isDisabled />
      ) : (
        <SideNavItem
          label={main}
          href={mainHref}
          icon={MAIN}
          isSelected={current === "main"}
          endContent={count}
        />
      )}
    </SideNav>
  );

  return (
    <>
      <AppShell
        className="vp-shell"
        variant="wash"
        height="auto"
        sideNav={nav}
        mobileNav={{ hasToggle: false, isOpen: menuOpen, onOpenChange: setMenuOpen }}
      >
        <div className="vp-top">
          {account === undefined ? (
            <SignOutButton lang={lang} />
          ) : (
            <div className="vp-top__store">
              <StoreLine account={account} />
            </div>
          )}
          <a className="vp-home" href={home}>
            <Wordmark />
          </a>
        </div>
        {children}
      </AppShell>
      {/* Astryx's TabList as a nav landmark: Home and the main item are links, More opens the drawer. */}
      <TabList
        className="vp-bottom"
        aria-label={t.navMenu}
        value={current}
        onChange={(value) => {
          if (value === "more") setMenuOpen(true);
        }}
        layout="fill"
        overflow="visible"
        size="lg"
      >
        <Tab className="vp-bottom__item" value="home" label={t.navHome} icon={HOME} href={home} />
        {mainHref === undefined ? (
          <Tab className="vp-bottom__item" value="main" label={main} icon={MAIN} aria-disabled />
        ) : (
          <Tab
            className="vp-bottom__item"
            value="main"
            label={main}
            icon={MAIN}
            href={mainHref}
            endContent={count}
          />
        )}
        <Tab
          className="vp-bottom__item"
          value="more"
          label={t.navMore}
          icon={MORE}
          aria-expanded={menuOpen}
        />
      </TabList>
    </>
  );
}

function StoreLine({ account }: { account: Account }): ReactNode {
  return (
    <>
      <Text as="span" weight="semibold" className="vp-store__name">
        {account.name}
      </Text>
      <span className="vp-store__state">
        <StatusDot variant={account.open ? "accent" : "neutral"} label="" aria-hidden />
        {account.state}
      </span>
    </>
  );
}
