import type { Answer, SignOut } from "./client";

/**
 * What the signed-in page shows, and when it asks the Worker: the staff check on opening, the 30
 * minutes without use, and signing out. Kept apart from React so its clock can be tested.
 *
 * The clock here is for the person only: auth-security-service ends a staff session after 30
 * minutes by itself, and the Worker's cookie runs out then. A check that lets the person in starts
 * both again, so the page makes one only when the person opened it or did something. The session is
 * the browser's, not the tab's, so each tab tells the others when its 30 minutes now end.
 */

export interface Desk {
  /** `away`: the 30 minutes are over, so the page shows nothing of the portal any more. */
  view: "checking" | "in" | "refused" | "away";
  /** Who is signed in, once the gateway has let them in. */
  email: string | undefined;
  refusal: { code: string; requestId: string | undefined } | undefined;
  /** `failed`: no answer says this browser is signed out, so it is not. */
  signingOut: "no" | "busy" | "failed";
  /** The last two minutes; `failed`: a press on "Stay signed in" did not get through. */
  soon: "no" | "yes" | "failed";
}

/** What one tab tells the others: it signed this browser out, or when the 30 minutes now end. */
export type News = "out" | { until: number };

export interface DeskDoor {
  /** The staff check (`/auth/session`); undefined when a sign-out dropped it. */
  ask: () => Promise<Answer | undefined>;
  signOut: (reason?: "idle") => Promise<SignOut>;
  now: () => number;
  go: (path: string) => void;
  /** Tells the browser's other tabs. */
  tell: (news: News) => void;
  changed: (desk: Desk) => void;
}

/** What the page shows before its first answer, on the server too. */
export const CHECKING: Desk = {
  view: "checking",
  email: undefined,
  refusal: undefined,
  signingOut: "no",
  soon: "no",
};

const SIGN_IN = "/sign-in";
const MINUTE_MS = 60_000;
const SOON_MS = 2 * MINUTE_MS;
/** Access itself was refused, not just a moment's trouble: the page ends there. */
const ENDS_THE_PAGE = new Set(["UNAUTHENTICATED", "FORBIDDEN", "TWO_FACTOR_REQUIRED"]);

/** The new end of the 30 minutes in another tab's news, if that is what it is. */
function newEnd(news: unknown): number | undefined {
  const until = typeof news === "object" && news !== null && "until" in news ? news.until : null;
  return typeof until === "number" && Number.isFinite(until) ? until : undefined;
}

export class StaffDesk {
  now: Desk = CHECKING;
  private readonly door: DeskDoor;
  /** When the 30 minutes end; looked at only once a check let the person in (`isWorking`). */
  private until = 0;
  private askedAt = 0;
  private isAsking = false;
  /** On its way to the sign-in page: nothing is asked or shown any more. */
  private isGone = false;

  constructor(door: DeskDoor) {
    this.door = door;
  }

  private show(change: Partial<Desk>): void {
    this.now = { ...this.now, ...change };
    this.door.changed(this.now);
  }

  private leaveFor(path: string): void {
    this.isGone = true;
    this.door.go(path);
  }

  /** The 30 minutes end later than this tab knew: never earlier, whichever tab says so. */
  private extend(until: number): void {
    this.until = Math.max(this.until, until);
    if (this.now.soon !== "no" && this.until - this.door.now() > SOON_MS) this.show({ soon: "no" });
  }

  /** The staff check with nothing on the page yet, or again after a refusal. */
  async open(): Promise<void> {
    if (this.isGone) return;
    this.show({ view: "checking", refusal: undefined });
    const answer = await this.check();
    if (answer === undefined || answer === "in") return;
    this.show({ view: "refused", refusal: answer });
  }

  /** One check: "in", why not, or undefined when there is nothing to show (dropped, or leaving). */
  private async check(): Promise<"in" | Desk["refusal"]> {
    if (this.isAsking) return undefined;
    this.isAsking = true;
    this.askedAt = this.door.now();
    const answer = await this.door.ask();
    this.isAsking = false;
    if (answer === undefined || this.isGone) return undefined;
    if (answer.ok) {
      const { email, idleInS } = answer.body;
      if (typeof email !== "string" || typeof idleInS !== "number") {
        return { code: "LOST", requestId: undefined };
      }
      // Counted from before the call: never later than the server's own clock.
      const until = this.askedAt + idleInS * 1_000;
      this.extend(until);
      this.show({ view: "in", email, soon: "no" });
      this.door.tell({ until });
      return "in";
    }
    if (answer.code === "SESSION_INVALID") {
      // The Worker has cleared the cookies and says why on the sign-in page.
      this.leaveFor(SIGN_IN);
      return undefined;
    }
    return { code: answer.code, requestId: answer.requestId };
  }

  private get isWorking(): boolean {
    return !this.isGone && this.now.view === "in" && this.now.signingOut !== "busy";
  }

  /** The person did something on the page: the 30 minutes start again, asked once a minute. */
  async acted(): Promise<void> {
    if (this.isWorking && this.door.now() - this.askedAt >= MINUTE_MS) await this.keep();
  }

  /** "Stay signed in", in the last two minutes. */
  async stay(): Promise<void> {
    if (this.isWorking) await this.keep();
  }

  private async keep(): Promise<void> {
    const answer = await this.check();
    if (answer === undefined || answer === "in") return;
    if (ENDS_THE_PAGE.has(answer.code)) {
      this.show({ view: "refused", refusal: answer, email: undefined, soon: "no" });
    } else if (this.now.soon !== "no") this.show({ soon: "failed" });
  }

  /** The clock: called every few seconds, and when the page is shown again. */
  async tick(): Promise<void> {
    if (!this.isWorking) return;
    const left = this.until - this.door.now();
    if (left <= 0) {
      this.show({ view: "away", soon: "no" });
      await this.leave();
    } else if (left <= SOON_MS && this.now.soon === "no") this.show({ soon: "yes" });
  }

  /** Signs out: the person asked, or their 30 minutes are over. */
  async leave(): Promise<void> {
    if (this.isGone || this.now.signingOut === "busy") return;
    const isIdle = this.now.view === "away";
    const wasChecking = this.now.view === "checking";
    this.show({ signingOut: "busy" });
    const answer = await this.door.signOut(isIdle ? "idle" : undefined);
    if (answer.ended) {
      this.door.tell("out");
      this.leaveFor(SIGN_IN);
      return;
    }
    if (isIdle && answer.idleInS !== undefined) {
      // Another tab was in use: this one goes on with the time the Worker says is left.
      this.extend(this.door.now() + answer.idleInS * 1_000);
      this.show({ view: "in", signingOut: "no" });
      return;
    }
    this.show({ signingOut: "failed" });
    // Signing out dropped the page's first check, so it is asked again.
    if (wasChecking) await this.open();
  }

  /** The connection is back: a sign-out after the 30 minutes that got lost goes out again. */
  async online(): Promise<void> {
    if (this.now.view === "away" && this.now.signingOut === "failed") await this.leave();
  }

  /**
   * Another tab's news. In use there, this tab goes on with it; anything else is a sign-out: the
   * sign-in page, where the Worker says what is so.
   */
  heard(news: unknown): void {
    const until = newEnd(news);
    if (until !== undefined) this.extend(until);
    else if (!this.isGone) this.leaveFor(SIGN_IN);
  }
}
