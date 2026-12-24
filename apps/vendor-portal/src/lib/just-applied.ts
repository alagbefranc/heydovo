/**
 * The seconds after a store applies (D-249). Its new token names the store at once, but
 * auth-security-service lets it in only when vendor-service's event has reached it (D-197): until
 * then every read is refused, the applicant's too. This tab knows that it just applied, so it asks
 * again instead of saying that no store is linked. A time only, nothing personal; a refused storage
 * just skips it.
 */
const KEY = "vp-applied-at";
const FOR_MS = 60_000;
const EVERY_MS = 3_000;
/** Longer than the event has ever a reason to take; a new sign-in by then reads the truth. */
const LATELY_MS = 60 * 60_000;

export function markApplied(storage: Storage): void {
  try {
    storage.setItem(KEY, String(Date.now()));
  } catch {
    // Storage refused: the page then says at once what it would say after a minute.
  }
}

/** How long ago this tab applied, in ms; undefined when it did not, or cannot say. */
function since(storage: Storage): number | undefined {
  try {
    const ms = Date.now() - Number(storage.getItem(KEY));
    return ms >= 0 ? ms : undefined;
  } catch {
    return undefined;
  }
}

/** After a pause, true: ask again. False at once in any other tab, and once a minute has passed. */
export async function justApplied(storage: Storage): Promise<boolean> {
  if ((since(storage) ?? FOR_MS) >= FOR_MS) return false;
  await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
  return true;
}

/** This tab applied within the hour, so a refusal is no proof that the sign-in has no store. */
export function appliedLately(storage: Storage): boolean {
  return (since(storage) ?? LATELY_MS) < LATELY_MS;
}
