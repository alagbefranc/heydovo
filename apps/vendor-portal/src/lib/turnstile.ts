import { TURNSTILE_SCRIPT } from "./security-headers";

/**
 * Turnstile on every call (docs/SECURITY.md rule 4; every secure-page route asks for a token): one
 * widget in `execute` mode, run once per call, so each request carries a fresh single-use token.
 * `interaction-only` keeps it invisible unless Cloudflare needs the person to tick a box.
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
}

export interface TurnstileApi {
  render(container: HTMLElement, options: WidgetOptions): string | undefined;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<TurnstileApi> | undefined;

/**
 * Loads Cloudflare's script once. A script element created by this (nonce-trusted) bundle runs
 * under 'strict-dynamic'; the CSP lists Turnstile's origin for CSP level 2 browsers.
 */
export function loadTurnstileScript(): Promise<TurnstileApi> {
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    if (window.turnstile !== undefined) {
      resolve(window.turnstile);
      return;
    }
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => {
      if (window.turnstile === undefined) reject(new Error("Turnstile did not start"));
      else resolve(window.turnstile);
    };
    script.onerror = () => {
      scriptPromise = undefined;
      reject(new Error("Turnstile could not load"));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export interface TurnstileOptions {
  siteKey: string;
  container: HTMLElement;
  locale: "en" | "fr";
  load?: () => Promise<TurnstileApi>;
  /** A challenge (or the script) that never answers gives up after this long. */
  timeoutMs?: number;
}

/** Long enough for a person to tick an interactive challenge; then the page offers "Try again". */
const SOLVE_TIMEOUT_MS = 90_000;

/** Returns a function that solves one challenge per call (calls are queued, one at a time). */
export function createTurnstile({
  siteKey,
  container,
  locale,
  load = loadTurnstileScript,
  timeoutMs = SOLVE_TIMEOUT_MS,
}: TurnstileOptions): () => Promise<string> {
  let widget: { api: TurnstileApi; id: string } | undefined;
  let pending: { resolve: (t: string) => void; reject: (e: Error) => void } | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const settle = (token: string | null) => {
    const p = pending;
    pending = undefined;
    if (p === undefined) return;
    if (token === null) p.reject(new Error("Turnstile challenge failed"));
    else p.resolve(token);
  };

  const solve = async (): Promise<string> => {
    if (siteKey === "") throw new Error("No Turnstile site key");
    if (widget === undefined) {
      const api = await load();
      const id = api.render(container, {
        sitekey: siteKey,
        execution: "execute",
        appearance: "interaction-only",
        language: locale,
        callback: (token) => {
          settle(token);
        },
        "error-callback": () => {
          settle(null);
        },
        "expired-callback": () => {
          settle(null);
        },
        "timeout-callback": () => {
          settle(null);
        },
      });
      if (id === undefined) throw new Error("Turnstile did not render");
      widget = { api, id };
    }
    const { api, id } = widget;
    return new Promise<string>((resolve, reject) => {
      pending = { resolve, reject };
      api.reset(id);
      api.execute(id);
    });
  };

  const solveInTime = (): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        settle(null);
        reject(new Error("Turnstile timed out"));
      }, timeoutMs);
    });
    return Promise.race([solve(), expired]).finally(() => {
      clearTimeout(timer);
    });
  };

  return () => {
    const next = queue.then(solveInTime, solveInTime);
    queue = next.catch(() => undefined);
    return next;
  };
}
