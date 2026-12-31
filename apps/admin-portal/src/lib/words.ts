import type { Said } from "../worker/session";

/** Every word of the staff portal's pages: English only (D-247). Refusals: refusals.ts. */
export const WORDS = {
  skip: "Skip to content",
  staff: "Staff",

  emailTitle: "What's your email?",
  emailLede: "Use the same one as for your Google sign-in.",
  emailLabel: "Email",
  continue: "Continue",
  passwordTitle: "Enter your password",
  passwordLabel: "Password",
  change: "Change",
  changeLabel: "Change email",
  signIn: "Sign in",
  noEmail: "Enter your email.",
  badEmail: "Enter a full email address, like ada@example.com.",
  noPassword: "Enter your password.",
  tick: "One quick check: tick the box to finish signing in.",
  silent:
    "The check never answered. If you use an ad or content blocker, turn it off for this page.",
  help: "Can't get in? Ask the owner to check your staff access.",

  lockedTitle: "Too many wrong codes",
  lockedBody:
    "That sign-in is over. Start again with your email and password, then use the newest code from your authenticator app.",
  startAgain: "Start again",

  codeTitle: "Enter the 6\u2011digit code from your authenticator app",
  codeLabel: "6\u2011digit code",
  codeHint: "The code changes every 30 seconds.",
  badCode: "Enter all 6 digits.",
  verify: "Verify code",
  otherAccount: "Use another account",
  lostDevice: "Lost your phone? Ask the owner to reset your authenticator app.",
  notCancelled:
    "That didn't work, so this sign-in is still open here. Check your connection and try again.",

  enrolTitle: "Set up your authenticator app",
  enrolLede:
    "Google Authenticator, 1Password and similar apps all work. You'll need a code from it each time you sign in.",
  enrolLoading: "Getting your key\u2026",
  enrolFailed: "We couldn't get your key. Try again.",
  tryAgain: "Try again",
  enrolScan: "1. Scan this code with the app",
  enrolQrAlt: "QR code with the key for your authenticator app",
  enrolKey: "Can't scan it? Enter this key in the app:",
  copy: "Copy key",
  copied: "Copied",
  enrolOpen: "On this phone? Open your authenticator app",
  enrolCode: "2. Enter the 6\u2011digit code the app shows",
  enrolBadCode:
    "That code doesn't match this key. Enter the newest one the app shows for Hey Dovo staff.",
  enrolButton: "Finish set-up",

  menu: "Menu",
  navigation: "Staff portal",
  home: "Home",
  more: "More",
  signedInAs: "Signed in as",
  signOut: "Sign out",
  signingOut: "Signing out\u2026",
  notSignedOut: "Signing out didn't work",
  notSignedOutBody:
    "You're probably still signed in on this browser. Check your connection and try again. If it keeps failing, reload the page first: your Google sign-in may have run out.",

  checking: "Checking your sign-in\u2026",
  reload: "Reload",
  reference: "Reference:",

  soon: "You'll be signed out in under 2 minutes",
  soonBody: "Nothing has been used here for a while.",
  soonFailed: "That didn't get through. Check your connection and try again.",
  stay: "Stay signed in",
  awayTitle: "Your 30 minutes are up",
  awayBusy: "Signing you out\u2026",
  awayFailed:
    "The sign-out didn't get through, so this browser may still be signed in. Check your connection and try again.",

  emptyTitle: "No staff pages yet",
  emptyBody:
    "Conversations, refunds, stores and reviews will each appear here and in the menu when their page is built. Until then there's nothing to do in the portal.",

  missingTitle: "This page doesn't exist",
  missingBody: "The address may be wrong, or its page isn't built yet.",
  toHome: "Go to Home",
} as const;

/** What the Worker did last (its own cookie, `COOKIES.said`), as the sign-in page says it. */
const NOTICES: Readonly<Record<Said, string>> = {
  out: "You're signed out.",
  "out-local":
    "You're signed out on this browser. We couldn't end the session at the sign-in service too; without use it stops working after 30 minutes.",
  "out-limit":
    "You're signed out on this browser. There were too many requests from your network in the last minute, so we didn't end the session at the sign-in service too; without use it stops working after 30 minutes.",
  idle: "You were signed out after 30 minutes without use.",
  codes: WORDS.lockedBody,
  ended: "Your sign-in has ended, so sign in again.",
  late: "That sign-in was open too long, so it was stopped. Start again.",
};

export const noticeText = (said: string | undefined): string | undefined =>
  said !== undefined && Object.hasOwn(NOTICES, said) ? NOTICES[said as Said] : undefined;
