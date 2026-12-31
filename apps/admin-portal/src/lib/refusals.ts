/**
 * What the staff portal says for each code it can be refused with. The staff check's codes are
 * api-gateway's (its proof check for a staff session, and what any service may answer): one code
 * can have several causes, and the words name them all, since the page cannot tell which it was.
 */

/** What can help: another try, a new visit (which asks Google again), or signing out. */
type Way = "again" | "reload" | "out";

export interface Refusal {
  title: string;
  body: string;
  way: Way;
}

const CHECK: Readonly<Record<string, Refusal>> = {
  UNAUTHENTICATED: {
    title: "Your two sign-ins don't match",
    body: "Your Google sign-in has run out, or it's for a different email than the one you used here. Reload this page to go through Google again, and use the same email for both.",
    way: "reload",
  },
  SESSION_INVALID: {
    title: "Your sign-in has ended",
    body: "30 minutes passed without use, or it was ended somewhere else. Reload this page to sign in again.",
    way: "reload",
  },
  TWO_FACTOR_REQUIRED: {
    title: "This sign-in needs a code",
    body: "It was made without a code from your authenticator app, so it can't open the portal. Sign out, then sign in again with a code.",
    way: "out",
  },
  FORBIDDEN: {
    title: "This account can't open the staff portal",
    body: "There's no staff access on record for it, or it also belongs to a store, which a staff account can't. If other people can't get in either, this web address may not be set up for staff yet. Ask the owner to check.",
    way: "again",
  },
  RATE_LIMITED: {
    title: "Too many tries",
    body: "You, or someone on the same network, asked too many times in the last minute. Wait a minute, then try again.",
    way: "again",
  },
  UNAVAILABLE: {
    title: "We can't check your access right now",
    body: "A part of Hey Dovo that checks staff sign-ins isn't answering. You're still signed in here. Try again in a minute.",
    way: "again",
  },
  INTERNAL_ERROR: {
    title: "Something broke on our side",
    body: "The check of your access failed with an error of ours, and not because of anything you did. Try again; if it keeps happening, send the owner the reference below.",
    way: "again",
  },
  VALIDATION_FAILED: {
    title: "The server didn't accept the portal's question",
    body: "That's a fault in the portal, not in your account. Reload the page to get its newest version; if it happens again, send the owner the reference below.",
    way: "reload",
  },
  NOT_FOUND: {
    title: "The server doesn't know this check",
    body: "The portal and the server behind it are probably on different versions, which happens for a moment during an update. Try again in a few minutes.",
    way: "again",
  },
  METHOD_NOT_ALLOWED: {
    title: "The server refused how the portal asked",
    body: "The portal's request arrived in a form the server doesn't take, which is ours to fix. Send the owner the reference below.",
    way: "reload",
  },
  CONFLICT: {
    title: "Something changed while we checked",
    body: "Your access was being changed at the same moment, so the server gave no answer either way. Try again now.",
    way: "again",
  },
  IDEMPOTENCY_KEY_REUSED: {
    title: "The server took this for an old request",
    body: "It had already answered another request under the same key, so it ignored this one. Reload the page to ask afresh.",
    way: "reload",
  },
  LOST: {
    title: "We couldn't reach the staff portal",
    body: "Check your connection first. If that's fine, your Google sign-in has probably run out, and reloading this page asks for it again.",
    way: "reload",
  },
};

const UNKNOWN: Refusal = {
  title: "We couldn't check your access",
  body: "The server gave a reason this page doesn't know yet. Reload the page; if it happens again, send the owner the reference below.",
  way: "reload",
};

/** What a refused staff check means, in words. */
export const checkRefusal = (code: string): Refusal =>
  (Object.hasOwn(CHECK, code) ? CHECK[code] : undefined) ?? UNKNOWN;

const SIGN_IN: Readonly<Record<string, string>> = {
  INVALID_CREDENTIALS: "That email and password don't match. Check both and try again.",
  CODE_INVALID:
    "That code didn't work. Codes change every 30 seconds, so enter the newest one from the app.",
  CAPTCHA_FAILED: "We couldn't confirm this sign-in came from a person. Try again.",
  RATE_LIMITED: "Too many tries. Wait a minute, then try again.",
  TWO_FACTOR_REQUIRED:
    "This account is a store's and has no authenticator app, so it can't open the staff portal.",
  VALIDATION_FAILED: "Enter your email and password.",
  FORBIDDEN: "This page can't be used from here. Open the staff portal from its own address.",
  UNAVAILABLE: "We can't check your sign-in right now. Try again in a minute.",
  LOST: "We couldn't reach the staff portal. Check your connection, then reload the page: your Google sign-in may have run out.",
};

/** What a refused sign-in step says under its field. */
export function signInError(code: string): string {
  const words = Object.hasOwn(SIGN_IN, code) ? SIGN_IN[code] : undefined;
  return words ?? "We can't check your sign-in right now. Try again in a minute.";
}
