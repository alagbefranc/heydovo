import type { Page } from "@playwright/test";

import { TURNSTILE_SCRIPT } from "../src/lib/security-headers";

/**
 * What Cloudflare does with the next check: lets the person through unseen, asks them to tick the
 * box, or says nothing at all (what its real script does when a blocker stops its frame).
 */
type Does = "pass" | "ask" | "silent";

declare global {
  interface Window {
    __standIn?: { does: string; checks: number };
  }
}

/**
 * Cloudflare's Turnstile stood in for, as the vendor portal's (apps/vendor-portal/e2e): the calls,
 * the callbacks and their order as its real script makes them, and a box of its size. Call it after
 * `fakeServices`, whose own stand-in only ever lets the person through, and before the page opens.
 * `script` is how the script itself arrives.
 */
export async function fakeTurnstile(page: Page, first: Does) {
  const state = {
    script: "comes" as "comes" | "never" | "refused",
    /** How often the page asked for the script. */
    fetched: 0,
  };
  // Also with what a later try adds to the address.
  const script = (url: URL): boolean => url.href.startsWith(TURNSTILE_SCRIPT);
  await page.route(script, async (route) => {
    state.fetched += 1;
    if (state.script === "never") return;
    if (state.script === "refused") return route.abort("blockedbyclient");
    await route.fulfill({
      contentType: "text/javascript",
      body: `(${standIn.toString()})(${JSON.stringify(first)});`,
    });
  });
  return Object.assign(state, {
    /** The box to tick, as the person sees it, in either language. */
    box: page.getByRole("checkbox", { name: /^(Verify you are human|Vérifiez que vous êtes)/ }),
    does: (next: Does) =>
      page.evaluate((does) => {
        if (window.__standIn !== undefined) window.__standIn.does = does;
      }, next),
    /** How many checks were run. */
    checks: () => page.evaluate(() => window.__standIn?.checks ?? 0),
  });
}

/** Runs in the page, in place of Cloudflare's script: it can use nothing from this file. */
function standIn(first: string): void {
  type Call = "callback" | "before-interactive-callback" | "after-interactive-callback";
  type Options = Record<Call, (token?: string) => void> & { language: string; size: string };
  const state = { does: first, checks: 0 };
  window.__standIn = state;
  const widgets = new Map<string, { host: HTMLElement; options: Options }>();
  let made = 0;
  const api = {
    render(container: HTMLElement, options: Options): string {
      const host = document.createElement("div");
      host.attachShadow({ mode: "open" });
      container.append(host);
      made += 1;
      widgets.set(`w${String(made)}`, { host, options });
      return `w${String(made)}`;
    },
    remove(id: string): void {
      widgets.get(id)?.host.remove();
      widgets.delete(id);
    },
    execute(id: string): void {
      const widget = widgets.get(id);
      if (widget === undefined) return;
      const { host, options } = widget;
      state.checks += 1;
      const token = `token-${String(state.checks)}`;
      const does = state.does;
      window.setTimeout(() => {
        if (!widgets.has(id) || does === "silent") return;
        if (does === "pass") {
          options.callback(token);
          return;
        }
        options["before-interactive-callback"]();
        const box = document.createElement("button");
        box.type = "button";
        box.setAttribute("role", "checkbox");
        box.setAttribute("aria-checked", "false");
        box.textContent =
          options.language === "fr" ? "Vérifiez que vous êtes humain" : "Verify you are human";
        const small = options.size === "compact";
        Object.assign(box.style, {
          ...{ display: "block", boxSizing: "border-box" },
          ...{ width: small ? "150px" : "300px", height: small ? "140px" : "65px" },
          ...{ border: "1px solid #d9d9d9", background: "#fafafa", color: "#232323" },
          ...{ padding: "0 12px", textAlign: "left", font: "14px sans-serif" },
          ...{ outlineColor: "#000", borderRadius: "0" },
        });
        box.addEventListener("click", () => {
          box.setAttribute("aria-checked", "true");
          options["after-interactive-callback"]();
          options.callback(token);
        });
        host.shadowRoot?.append(box);
      }, 200);
    },
  };
  Object.assign(window, { turnstile: api });
}
