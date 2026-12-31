import { TURNSTILE_SCRIPT } from "./security-headers";

/**
 * Turnstile on every call (docs/SECURITY.md rule 4; every secure-page route asks for a token): one
 * widget in `execute` mode, run once per call, so each request carries a fresh single-use token.
 * `interaction-only` keeps it invisible unless Cloudflare needs the person to tick a box: `onAsk`
 * then says so, and the page has to (D-260, D-262), or it only looks as if it keeps loading.
 */

export interface WidgetOptions {
  sitekey: string;
  execution: "execute";
  appearance: "interaction-only";
  language: string;
  callback: (token: string) => void;
  "error-callback": () => void;
  "expired-callback": () => void;
  "timeout-callback": () => void;
  /** Before the box shows for the person to tick, and once it has been ticked. */
  "before-interactive-callback": () => void;
  "after-interactive-callback": () => void;
  /** This browser cannot run the check at all. */
  "unsupported-callback": () => void;
}

export interface TurnstileApi {
  render(container: HTMLElement, options: WidgetOptions): string | undefined;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/**
 * Cloudflare never answered: its script did not come, or its check went silent. A content or ad
 * blocker does this (a blocked check says nothing at all), and so does a lost connection.
 */
export class TurnstileSilent extends Error {}

/**
 * How long the script, and then the check, may take while nobody is asked for anything. The real
 * check, script and all, took 10 seconds at 400 kbps on a phone six times slower than this machine.
 */
const SILENT_MS = 20_000;

/**
 * How long one check may take in all, the script and the person's tick included: long enough to
 * notice the box and tick it, and no longer than before D-262, since the call waiting for the check
 * may hold a PIN.
 */
const WHOLE_MS = 90_000;

/** The script on its way: kept only until it has come or failed, so a failed one is fetched again. */
let coming: Promise<TurnstileApi> | undefined;
/** Ends that wait: whichever try brings the script, also one that was given up on, serves it. */
let arrived: ((api: TurnstileApi) => void) | undefined;
let failures = 0;

/**
 * Loads Cloudflare's script once. A script element created by this (nonce-trusted) bundle runs
 * under 'strict-dynamic'; the CSP lists Turnstile's origin for CSP level 2 browsers.
 */
export function loadTurnstileScript(): Promise<TurnstileApi> {
  if (window.turnstile !== undefined) return Promise.resolve(window.turnstile);
  coming ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    let over = false;
    const done = (api: TurnstileApi | undefined, why: string): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      coming = arrived = undefined;
      if (api !== undefined) {
        resolve(api);
        return;
      }
      failures += 1;
      script.remove();
      reject(new TurnstileSilent(why));
    };
    const timer = setTimeout(() => {
      done(undefined, "Turnstile never loaded");
    }, SILENT_MS);
    // The browser joins a second request for the same address to a first one that still hangs, so a
    // later try asks under its own (Cloudflare's script takes no notice of the extra word).
    script.src =
      failures === 0 ? TURNSTILE_SCRIPT : `${TURNSTILE_SCRIPT}&try=${String(failures + 1)}`;
    script.async = true;
    script.onload = () => {
      if (window.turnstile !== undefined) arrived?.(window.turnstile);
      else done(undefined, "Turnstile did not start");
    };
    script.onerror = () => {
      done(undefined, "Turnstile could not load");
    };
    arrived = (api) => {
      done(api, "");
    };
    document.head.appendChild(script);
  });
  return coming;
}

export interface TurnstileOptions {
  siteKey: string;
  container: HTMLElement;
  locale: "en" | "fr";
  /** Told `true` when the person has to tick the box, `false` once that is over, however it ends. */
  onAsk?: (asked: boolean) => void;
  load?: () => Promise<TurnstileApi>;
}

/** One check on its way: how it ends, and whether it waits for the person. */
interface Check {
  end: (outcome: string | Error) => void;
  wait: (asked: boolean) => void;
}

interface Widget {
  api: TurnstileApi;
  id: string;
}

/** Returns a function that solves one challenge per call (calls are queued, one at a time). */
export function createTurnstile({
  siteKey,
  container,
  locale,
  onAsk,
  load = loadTurnstileScript,
}: TurnstileOptions): () => Promise<string> {
  let widget: Widget | undefined;
  let check: Check | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const render = async (): Promise<Widget> => {
    const api = await load();
    // A widget that was given up on may still answer: only the one in use is listened to.
    const mine = (): Check | undefined =>
      widget !== undefined && widget.id === id ? check : undefined;
    const refused = (): void => {
      mine()?.end(new Error("Turnstile challenge failed"));
    };
    const id = api.render(container, {
      sitekey: siteKey,
      execution: "execute",
      appearance: "interaction-only",
      language: locale,
      callback: (token) => {
        mine()?.end(token);
      },
      "error-callback": refused,
      "expired-callback": refused,
      "timeout-callback": refused,
      "unsupported-callback": refused,
      "before-interactive-callback": () => {
        mine()?.wait(true);
      },
      "after-interactive-callback": () => {
        mine()?.wait(false);
      },
    });
    if (id === undefined) throw new Error("Turnstile did not render");
    return { api, id };
  };

  const solve = async (): Promise<string> => {
    if (siteKey === "") throw new Error("No Turnstile site key");
    const whole = setTimeout(() => {
      check?.end(new Error("Turnstile's box was not ticked"));
    }, WHOLE_MS);
    try {
      return await run();
    } finally {
      clearTimeout(whole);
    }
  };

  const run = async (): Promise<string> => {
    widget ??= await render();
    const { api, id } = widget;
    try {
      return await new Promise<string>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let asking = false;
        const ask = (asked: boolean): void => {
          if (asked === asking) return;
          asking = asked;
          onAsk?.(asked);
        };
        check = {
          end: (outcome) => {
            clearTimeout(timer);
            check = undefined;
            ask(false);
            if (typeof outcome === "string") resolve(outcome);
            else reject(outcome);
          },
          wait: (asked) => {
            clearTimeout(timer);
            if (!asked)
              timer = setTimeout(() => {
                check?.end(new TurnstileSilent("Turnstile never answered"));
              }, SILENT_MS);
            ask(asked);
          },
        };
        check.wait(false);
        api.reset(id);
        api.execute(id);
      });
    } catch (error) {
      // The next call starts from nothing: this widget may be stuck, or showing its own error.
      check?.end(new Error("Turnstile could not run"));
      widget = undefined;
      api.remove(id);
      throw error;
    }
  };

  return () => {
    const next = queue.then(solve, solve);
    queue = next.catch(() => undefined);
    return next;
  };
}
