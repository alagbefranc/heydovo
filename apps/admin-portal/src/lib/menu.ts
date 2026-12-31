import { WORDS } from "./words";

/**
 * The menu until the page knows the person's role (D-247). Nothing in the contract tells a page its
 * own role yet (`getMyAccess`, docs/PENDING.md), and guessing one from what the services refuse
 * would be asking questions only to be refused. So the menu holds only what all four roles may
 * open, and an item is added with its page, never before. A page that some role may not open waits
 * for that method. The menu is a convenience either way: the services refuse whatever it shows.
 */
export const MENU = [{ id: "home", label: WORDS.home, href: "/" }] as const;
