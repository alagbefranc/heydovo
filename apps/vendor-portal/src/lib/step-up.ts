import { type Answer, type Ask, alone } from "./client";
import { LOCALE, nbsp } from "./home";
import { type Lang, MESSAGES, fill } from "./i18n";

/**
 * A fresh authenticator code without signing out (D-249), for what docs/AUTH.md §3 asks one of the
 * last 10 minutes for (the payout account). The Worker's part is `/auth/step-up` and
 * `/auth/refresh` (src/worker/portal-worker.ts); the dialog is src/components/StepUpDialog.tsx.
 * "busy": nothing was sent, another call would not end. "failed": nobody can say, so the next code
 * is the way on. "ended": the session is over. `pausedS`: too many wrong codes in an hour, so no
 * code is taken for that many seconds; the person stays signed in (D-257).
 */
export type CodeAnswer =
  "done" | "wrong" | "limited" | "busy" | "failed" | "ended" | { pausedS: number };

/** The pause's whole length, when the Worker's answer does not say what is left of it. */
const PAUSE_S = 3_600;

/** When the session's newest code was accepted, once its tokens are new; or why they are not. */
async function renew(ask: Ask): Promise<number | "ended" | "limited" | "failed"> {
  const answer = await ask("/auth/refresh");
  if (answer.ok) {
    const at = (answer.body as { twoFactorAt?: unknown } | null)?.twoFactorAt;
    return typeof at === "number" ? at : "failed";
  }
  if (answer.status === 401) return "ended";
  return answer.code === "RATE_LIMITED" ? "limited" : "failed";
}

const REFUSED: Readonly<Record<string, CodeAnswer>> = {
  CODE_INVALID: "wrong",
  RATE_LIMITED: "limited",
};

/**
 * One code, sent once. The tokens are renewed first, each time: Supabase takes a token one behind
 * its newest (an answer that got lost), and ends the session for one two behind. When the code's
 * own answer is lost or says neither yes nor no, the session says whether it was accepted: its
 * newest code is newer than before. Only the session itself can say that it is over.
 */
export async function checkCode(ask: Ask, code: string): Promise<CodeAnswer> {
  const before = await renew(ask);
  if (typeof before === "string") return before;
  const answer: Answer = await ask("/auth/step-up", { code });
  if (answer.ok) return "done";
  if (answer.code === "TOO_MANY_CODES") return { pausedS: answer.retryAfterS ?? PAUSE_S };
  const refused = Object.hasOwn(REFUSED, answer.code) ? REFUSED[answer.code] : undefined;
  if (refused !== undefined) return refused;
  const after = await renew(ask);
  if (after === "ended") return "ended";
  return typeof after === "number" && after > before ? "done" : "failed";
}

/** A code from the person, with every other call held back while it is checked. */
export async function stepUp(code: string): Promise<CodeAnswer> {
  return (await alone((ask) => checkCode(ask, code))) ?? "busy";
}

/** New tokens for this session, asked for once. Whatever comes of it, the person stays signed in. */
export async function renewSession(): Promise<void> {
  await alone(renew);
}

/** What a pause says: when it ends on this device's clock, to the minute and never too early. */
export function pausedText(lang: Lang, pausedS: number, now: number): string {
  const end = Math.ceil((now + pausedS * 1_000) / 60_000) * 60_000;
  const time = new Intl.DateTimeFormat(LOCALE[lang], { hour: "numeric", minute: "2-digit" });
  return fill(MESSAGES[lang].stepUpPaused, { time: nbsp(time.format(end)) });
}
