/**
 * The signed-in moment (peak-end, D-167): the code step marks this tab, and the landing page shows
 * "You're signed in" once. A flag only, no token or personal data; a refused storage just skips it.
 */
const KEY = "vp-welcome";

export function markWelcome(storage: Storage): void {
  try {
    storage.setItem(KEY, "1");
  } catch {
    // Storage refused (private mode, policy): the moment is a nicety, not a step.
  }
}

export function takeWelcome(storage: Storage): boolean {
  try {
    const shown = storage.getItem(KEY) === "1";
    storage.removeItem(KEY);
    return shown;
  } catch {
    return false;
  }
}
