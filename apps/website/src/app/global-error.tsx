"use client";

import "./globals.css";

import { Button } from "@astryxdesign/core/Button";
import { Eyebrow, HeyDovoTheme, themeRootAttributes, Wordmark } from "@heydovo/ui";
import type { ReactNode } from "react";

import { funnelDisplay, funnelSans } from "./fonts";

/**
 * Shown when a root layout itself fails. It replaces the layout, so it brings its own <html>, the
 * theme and the stylesheets; Next.js renders it under the same per-request nonce. The language of
 * the failed page is not known here, so it says the same thing in English and French.
 */
export default function GlobalError({ reset }: { error: Error; reset: () => void }): ReactNode {
  return (
    <html
      lang="en-CA"
      className={`${funnelDisplay.variable} ${funnelSans.variable}`}
      {...themeRootAttributes}
    >
      <body>
        <HeyDovoTheme>
          <main id="main" className="missing">
            <div className="container missing__inner">
              <a className="missing__home" href="/">
                <Wordmark />
                <span className="hd-vh">, home</span>
              </a>
              <Eyebrow>Something went wrong</Eyebrow>
              <h1 className="hd-two-tone missing__title">This page didn’t load.</h1>
              <p className="lede">Try again in a moment, or text Dovo.</p>
              <div lang="fr-CA">
                <h2 className="missing__subtitle">Cette page ne s’est pas chargée.</h2>
                <p className="lede">Réessayez dans un instant, ou textez Dovo.</p>
              </div>
              <div className="missing__actions">
                <Button
                  label="Try again · Réessayer"
                  variant="secondary"
                  size="lg"
                  onClick={reset}
                />
              </div>
            </div>
          </main>
        </HeyDovoTheme>
      </body>
    </html>
  );
}
