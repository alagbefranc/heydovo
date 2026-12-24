/**
 * Turns for the portal's calls (D-249): every call shares one lock, and what replaces the session's
 * tokens (a fresh code, src/lib/step-up.ts) has it alone, so nothing else is on its way with the
 * tokens it is about to spend. The lock is the browser's own (Web Locks): it holds across tabs, in
 * the order asked, and is let go when its page closes. Every wait here ends by itself.
 */
const NAME = "vp-session";

/** Absent in browsers older than this portal supports (Next.js 16's list all have it). */
const manager = (): LockManager | undefined =>
  (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;

/** `run`'s own answer in its turn, or undefined when its turn did not come in `waitMs`. */
async function inTurn<T>(
  locks: LockManager,
  mode: LockMode,
  waitMs: number,
  run: () => Promise<T>,
): Promise<{ value: T } | undefined> {
  const wait = new AbortController();
  const timer = setTimeout(() => {
    wait.abort();
  }, waitMs);
  const turn = { given: false };
  try {
    return await locks.request(NAME, { mode, signal: wait.signal }, async () => {
      turn.given = true;
      return { value: await run() };
    });
  } catch (error) {
    if (turn.given) throw error;
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Beside every other call; after `waitMs` all the same, since a turn alone is over by then. */
export async function together<T>(waitMs: number, run: () => Promise<T>): Promise<T> {
  const locks = manager();
  if (locks === undefined) return run();
  const turn = await inTurn(locks, "shared", waitMs, run);
  return turn === undefined ? run() : turn.value;
}

/** With no other call on its way in any tab, or not at all. */
export async function apart<T>(waitMs: number, run: () => Promise<T>): Promise<T | undefined> {
  const locks = manager();
  if (locks === undefined) return undefined;
  return (await inTurn(locks, "exclusive", waitMs, run))?.value;
}
