"use client";

import { AppShell } from "@astryxdesign/core/AppShell";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { SideNav, SideNavItem } from "@astryxdesign/core/SideNav";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { Wordmark } from "@heydovo/ui";
import { type ReactNode, useState } from "react";

import { post } from "../lib/client";
import { type Lang, MESSAGES, SUPPORT_EMAIL } from "../lib/i18n";
import { objectSrc } from "../lib/photos";
import type { Portal } from "../lib/setup";

/** The account pill's store: its name and whether it takes orders (display only). */
export interface Account {
  name: string;
  place: string | undefined;
  state: "open" | "paused" | "notOpen";
}

/**
 * Line icons in ink (currentColor), 20 px, decorative: Astryx's set has no home, orders or catalogue
 * glyph (D-180 amendment: simple outline glyphs in the nav). More is Astryx's own "menu" icon.
 */
const glyph = (d: string): ReactNode => (
  <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="vp-glyph">
    <path d={d} />
  </svg>
);
const HOME = glyph("M3.5 8.5 10 3l6.5 5.5V16a1 1 0 0 1-1 1H12v-5H8v5H4.5a1 1 0 0 1-1-1V8.5Z");
const MAIN = glyph("M4 4.5h12v11H4zM4 8h12M7.5 11h5");
const CATALOGUE = glyph("M4 4h5v5H4zM11 4h5v5h-5zM4 11h5v5H4zM11 11h5v5h-5z");
const MORE = <Icon icon="menu" aria-hidden />;

/**
 * The app shell, GlossGenius's pattern (D-180, mapping §2): a full-height soft sidebar with the ink
 * wordmark, the account pill under it (store · city · status; it opens Help and Sign out), then
 * the menu, and the page in white beside it. The niche's main item (Orders, Jobs or Calendar,
 * src/lib/setup.ts) and Catalogue show disabled until their pages exist (Orders is a link for an
 * approved, paused or closed store since D-197). On the phone the sidebar
 * is a drawer, the pill heads the page, and a 4-item bottom bar: Home, the main item, Catalogue,
 * More (which opens the drawer).
 */
export function PortalShell({
  lang,
  account,
  setup,
  menu,
  mainHref,
  current = "home",
  children,
}: {
  lang: Lang;
  account: Account | undefined;
  /** Get started's steps done and in all, while it shows; undefined once approved. */
  setup: { done: number; total: number } | undefined;
  /** The niche's main menu item (Orders before the answer). */
  menu: Portal["menu"];
  /**
   * Where the niche's main item goes once its page exists (Orders for an approved, paused or
   * closed store, D-197); undefined keeps it disabled.
   */
  mainHref?: string | undefined;
  /** The page showing: Home (or Get started) or the main item's. */
  current?: "home" | "main";
  children: ReactNode;
}): ReactNode {
  const t = MESSAGES[lang];
  const [leaving, setLeaving] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const home = `/${lang}`;
  const main = t[menu ?? "navOrders"];

  const signOut = async (): Promise<void> => {
    setLeaving(true);
    const answer = await post("/auth/sign-out");
    // Signed out here either way; say so honestly when the server could not end the session.
    window.location.assign(`/${lang}/sign-in?r=${answer.ok ? "out" : "out-local"}`);
  };

  const pill =
    account === undefined ? null : (
      <AccountMenu
        lang={lang}
        account={account}
        leaving={leaving}
        onSignOut={() => {
          void signOut();
        }}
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
          {pill}
        </div>
      }
    >
      {setup === undefined ? (
        <SideNavItem label={t.navHome} href={home} icon={HOME} isSelected={current === "home"} />
      ) : (
        <SideNavItem
          label={t.navGetStarted}
          href={home}
          icon={
            <span className="vp-count" aria-hidden="true">
              {setup.done}/{setup.total}
            </span>
          }
          isSelected={current === "home"}
        />
      )}
      {mainHref === undefined ? (
        <SideNavItem label={main} icon={MAIN} isDisabled />
      ) : (
        <SideNavItem label={main} href={mainHref} icon={MAIN} isSelected={current === "main"} />
      )}
      <SideNavItem label={t.navCatalogue} icon={CATALOGUE} isDisabled />
    </SideNav>
  );

  return (
    <>
      <AppShell
        className="vp-shell"
        variant="elevated"
        height="auto"
        sideNav={nav}
        mobileNav={{ hasToggle: false, isOpen: menuOpen, onOpenChange: setMenuOpen }}
      >
        {pill === null ? null : <div className="vp-pill-row">{pill}</div>}
        {children}
      </AppShell>
      {/* Astryx's TabList as a nav landmark: Home and the niche's main item links (the main item
          once its page exists, D-197), Catalogue disabled until its page exists, More opens the
          drawer. */}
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
          <Tab className="vp-bottom__item" value="main" label={main} icon={MAIN} href={mainHref} />
        )}
        <Tab
          className="vp-bottom__item"
          value="catalogue"
          label={t.navCatalogue}
          icon={CATALOGUE}
          aria-disabled
        />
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

/**
 * The account pill (the store's illustrated storefront, store · city, then Open / Paused / Not open yet): an
 * Astryx Button with an Avatar opening the DropdownMenu with Help and Sign out. Shown only once the
 * store is read (on the client), so the Avatar's size style is set from script, which the CSP
 * allows.
 */
function AccountMenu({
  lang,
  account,
  leaving,
  onSignOut,
}: {
  lang: Lang;
  account: Account;
  leaving: boolean;
  onSignOut: () => void;
}): ReactNode {
  const t = MESSAGES[lang];
  const state =
    account.state === "open"
      ? t.pillOpen
      : account.state === "paused"
        ? t.pillPaused
        : t.pillNotOpen;
  const where = account.place === undefined ? account.name : `${account.name} · ${account.place}`;
  return (
    <DropdownMenu
      renderTrigger={(props) => (
        <Button
          {...props}
          className="vp-pill"
          variant="ghost"
          label={`${where}, ${state}`}
          icon={
            <Avatar className="vp-pill__avatar" src={objectSrc("storefront")} alt="" size={36} />
          }
        >
          <span className="vp-pill__text">
            <Text as="span" weight="semibold" className="vp-pill__name">
              {where}
            </Text>{" "}
            <span className="vp-pill__state">
              <StatusDot
                variant={account.state === "open" ? "accent" : "neutral"}
                label=""
                aria-hidden
              />
              <span>{state}</span>
            </span>
          </span>
        </Button>
      )}
      items={[
        { label: t.help, href: `mailto:${SUPPORT_EMAIL}` },
        { label: leaving ? t.signingOut : t.signOut, onClick: onSignOut, isDisabled: leaving },
      ]}
    />
  );
}
