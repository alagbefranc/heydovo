/**
 * A circuit breaker for calls to outside providers: Stripe, Telnyx, Uber Direct, OpenAI (through
 * AI Gateway) and maps (docs/SYSTEM_DESIGN.md, point 18). Not for internal RPC.
 *
 * - Every call has a timeout, and a fallback the caller chose: a value, or "throw" to fail closed
 *   (Stripe: nothing is charged when Stripe cannot be reached, root CLAUDE.md rule 12).
 * - After repeated failures it stops calling the provider for a short time and takes the fallback
 *   straight away; then one probe call decides whether to close again.
 * - It never retries. A timed-out write to a provider is an unknown outcome, resolved with the same
 *   idempotency key by the caller, never by the breaker.
 *
 * State lives in memory, one breaker per provider per isolate (module scope, never a field of a
 * Durable Object). That is a deliberate exception to "no in-memory state shared between requests"
 * (docs/SYSTEM_DESIGN.md, point 5): losing it, or isolates disagreeing, only costs a few extra
 * failed calls, never a wrong result. Switching a provider off for everyone is a feature flag
 * (`forceOpen`).
 */

export type Verdict = "ok" | "failure" | { failure: true; retryAfterMs: number } | "credentials";

export type FallbackReason = "open" | "timeout" | "failure";

export interface BreakerOptions {
  /** For errors and metrics, for example "stripe". */
  provider: string;
  /** Consecutive failures that open the breaker (default 5). */
  consecutiveFailures?: number;
  /** Or this failure rate over `windowMs`, once `minCalls` calls were made (defaults 0.5, 30 s, 10). */
  failureRate?: number;
  windowMs?: number;
  minCalls?: number;
  /** First open period, doubled after each failed probe up to `maxOpenMs` (defaults 20 s, 2 min). */
  openMs?: number;
  maxOpenMs?: number;
  /** A provider switched off by a feature flag: always take the fallback. */
  forceOpen?: () => boolean;
  /** Told when a provider refuses our credentials (401 / 403): a bad or rotated key. */
  onCredentialsRejected?: (provider: string) => void;
  now?: () => number;
  random?: () => number;
}

export interface BreakerCallOptions<T> {
  timeoutMs: number;
  /** What to do without an answer. "throw" raises `ProviderUnavailableError`. */
  fallback: ((reason: FallbackReason) => T | Promise<T>) | "throw";
  /** How to read a result; by default a `Response` is judged by its status, anything else is ok. */
  classify?: (result: T) => Verdict;
  /** Whether a thrown error counts against the provider (default: yes, except an abort we asked for). */
  isFailure?: (error: unknown) => boolean;
}

/** Raised when a call with `fallback: "throw"` gets no usable answer. Carries no request data. */
export class ProviderUnavailableError extends Error {
  override readonly name = "ProviderUnavailableError";
  readonly code = "UNAVAILABLE";
  readonly status = 503;
  readonly provider: string;
  readonly reason: FallbackReason;

  constructor(provider: string, reason: FallbackReason) {
    super(`${provider} unavailable (${reason})`);
    this.provider = provider;
    this.reason = reason;
  }
}

/** Retry-After in seconds or as an HTTP date; 0 when absent or unreadable. Capped by the breaker. */
function retryAfterMs(response: Response, now: number = Date.now()): number {
  const header = response.headers.get("retry-after");
  if (header === null) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1_000 : 0;
  const date = Date.parse(header);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

/** Default reading of an HTTP response from a provider. */
export function classifyResponse(response: Response): Verdict {
  const { status } = response;
  if (status === 401 || status === 403) return "credentials";
  if (status === 429) return { failure: true, retryAfterMs: retryAfterMs(response) };
  if (status === 408 || status >= 500) return "failure";
  return "ok";
}

const TIMED_OUT = Symbol("timed out");

export interface Breaker {
  call<T>(fn: (signal: AbortSignal) => Promise<T>, options: BreakerCallOptions<T>): Promise<T>;
  /** "closed", "open" or "half-open", for tests and metrics. */
  state(): "closed" | "open" | "half-open";
}

export function createBreaker(options: BreakerOptions): Breaker {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const threshold = options.consecutiveFailures ?? 5;
  const rate = options.failureRate ?? 0.5;
  const windowMs = options.windowMs ?? 30_000;
  const minCalls = options.minCalls ?? 10;
  const baseOpenMs = options.openMs ?? 20_000;
  const maxOpenMs = options.maxOpenMs ?? 120_000;

  let consecutive = 0;
  let recent: { at: number; failed: boolean }[] = [];
  let openUntil = 0;
  let openMs = baseOpenMs;
  let probing = false;
  // Bumped whenever the breaker opens or closes: a call that started before that is ignored, so a
  // burst of calls already in flight cannot open it again and again or pass for the probe.
  let generation = 0;

  const isOpen = (): boolean => now() < openUntil;
  const state = (): "closed" | "open" | "half-open" =>
    isOpen() ? "open" : openUntil > 0 ? "half-open" : "closed";

  function open(retryAfterMs = 0): void {
    const jitter = 1 + random() * 0.2;
    // A provider's Retry-After is honoured, but never beyond our own maximum.
    openUntil = now() + Math.min(maxOpenMs, Math.max(retryAfterMs, openMs * jitter));
    openMs = Math.min(maxOpenMs, openMs * 2);
    consecutive = 0;
    recent = [];
    generation++;
  }

  function close(): void {
    openUntil = 0;
    openMs = baseOpenMs;
    generation++;
  }

  function record(started: number, probe: boolean, failed: boolean, retryAfterMs: number): void {
    if (started !== generation) return;
    if (probe) {
      if (failed) open(retryAfterMs);
      else close();
      return;
    }
    if (state() !== "closed") return;
    const at = now();
    recent = recent.filter((entry) => at - entry.at < windowMs);
    recent.push({ at, failed });
    consecutive = failed ? consecutive + 1 : 0;
    const failures = recent.filter((entry) => entry.failed).length;
    // A 429 counts like any failure: one rate-limited request (one user's AI budget, one number's
    // limit) must not stop the provider for everyone. Its Retry-After only sets how long the
    // breaker stays open once the thresholds trip.
    if (
      consecutive >= threshold ||
      (recent.length >= minCalls && failures / recent.length >= rate)
    ) {
      open(retryAfterMs);
    }
  }

  async function fallback<T>(
    callOptions: BreakerCallOptions<T>,
    reason: FallbackReason,
  ): Promise<T> {
    if (callOptions.fallback === "throw") {
      throw new ProviderUnavailableError(options.provider, reason);
    }
    return callOptions.fallback(reason);
  }

  type Outcome<T> =
    | { kind: "result"; value: T }
    | { kind: "fallback"; reason: FallbackReason }
    | { kind: "rethrow"; error: unknown };

  /** Runs the call and records what happened. Never calls the fallback itself. */
  async function attempt<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    callOptions: BreakerCallOptions<T>,
    started: number,
    probe: boolean,
  ): Promise<Outcome<T>> {
    const controller = new AbortController();
    // An object, so the checks below see the timer's change (a plain local looks constant).
    const timing = { timedOut: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The timer wins even if the provider call ignores the abort signal (a client library that
    // never gives up must not hang the request).
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        timing.timedOut = true;
        controller.abort();
        resolve(TIMED_OUT);
      }, callOptions.timeoutMs);
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => fn(controller.signal)),
        timeout,
      ]);
      if (result === TIMED_OUT || timing.timedOut) {
        record(started, probe, true, 0);
        return { kind: "fallback", reason: "timeout" };
      }
      const verdict =
        callOptions.classify?.(result) ??
        (result instanceof Response ? classifyResponse(result) : "ok");
      if (verdict === "credentials") {
        // A bad key is our problem, not the provider's: alert, but do not open the breaker.
        options.onCredentialsRejected?.(options.provider);
        record(started, probe, false, 0);
        return { kind: "result", value: result };
      }
      if (verdict === "ok") {
        record(started, probe, false, 0);
        return { kind: "result", value: result };
      }
      record(started, probe, true, typeof verdict === "object" ? verdict.retryAfterMs : 0);
      return { kind: "fallback", reason: "failure" };
    } catch (error) {
      if (timing.timedOut) {
        record(started, probe, true, 0);
        return { kind: "fallback", reason: "timeout" };
      }
      if (callOptions.isFailure?.(error) === false) {
        record(started, probe, false, 0);
        return { kind: "rethrow", error };
      }
      record(started, probe, true, 0);
      return { kind: "fallback", reason: "failure" };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    state,
    async call<T>(
      fn: (signal: AbortSignal) => Promise<T>,
      callOptions: BreakerCallOptions<T>,
    ): Promise<T> {
      if (options.forceOpen?.() === true || isOpen()) return fallback(callOptions, "open");
      const probe = state() === "half-open";
      if (probe && probing) return fallback(callOptions, "open");
      if (probe) probing = true;
      const started = generation;
      let outcome: Outcome<T>;
      try {
        outcome = await attempt(fn, callOptions, started, probe);
      } finally {
        if (probe) probing = false;
      }
      // The fallback runs after the outcome is recorded, so an error it throws (fail closed) is
      // never counted against the provider a second time.
      if (outcome.kind === "result") return outcome.value;
      if (outcome.kind === "rethrow") throw outcome.error;
      return fallback(callOptions, outcome.reason);
    },
  };
}
