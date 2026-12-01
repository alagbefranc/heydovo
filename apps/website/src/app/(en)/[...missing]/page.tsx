import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { en } from "../../../content/en";

// Next.js adds <meta name="robots" content="noindex"> to every 404 itself.
export const metadata: Metadata = { title: en.notFound.title };

/**
 * Any English path with no page is a 404 inside the English root layout (theme, nonce CSP,
 * `lang="en-CA"`); `not-found.tsx` beside the layout renders it. French paths have their own.
 */
export default function Missing(): never {
  notFound();
}
