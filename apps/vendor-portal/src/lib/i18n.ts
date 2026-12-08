/**
 * Every word the vendor portal shows, in English and French (test/i18n.test.ts keeps the keys and
 * placeholders equal). French puts U+00A0 before ? ! : ; (packages/ui fonts have no U+202F). The
 * French copy is a draft for the native-speaker check (docs/design/VENDOR_PORTAL.md, Q16 of the
 * direction).
 */

export const LANGS = ["en", "fr"] as const;
export type Lang = (typeof LANGS)[number];

export function isLang(value: unknown): value is Lang {
  return value === "en" || value === "fr";
}

const NBSP = " ";

const en = {
  languageLabel: "Language",
  skipToContent: "Skip to content",

  // Sign in: (a) the email, (b) the password, (c) the code; one plain question per screen
  signInTitle: "What's your email?",
  emailLabel: "Email",
  continueButton: "Continue",
  passwordTitle: "Enter your password",
  changeEmail: "Change",
  changeEmailLabel: "Change email",
  passwordLabel: "Password",
  signInButton: "Sign in",
  trouble: "Trouble signing in? Write to",

  // Two-step code
  codeTitle: "Enter the 6\u2011digit code from your authenticator app",
  codeLabel: "6\u2011digit code",
  codeHint: "The code changes every 30 seconds.",
  verifyButton: "Verify code",
  otherAccount: "Use another account",
  lostDevice:
    "Lost your phone or authenticator? Support checks it's you before two-step sign-in is reset. Write to",

  // Refusals
  errCredentials: "That email and password don't match. Check both and try again.",
  errCode: "That code didn't work. Codes change every 30 seconds, so enter the newest one.",
  errCodeFormat: "Enter the 6 digits from your authenticator app.",
  errFields: "Enter your email and password.",
  errEmail: "Enter your email address.",
  errEmailFormat: "That doesn't look like an email address. Check it and try again.",
  errPassword: "Enter your password.",
  errCaptcha: "We couldn't confirm this sign-in came from a person. Try again.",
  errRateLimited: "Too many tries. Wait a few minutes, then try again.",
  errUnavailable: "We can't check your sign-in right now. Try again in a minute.",
  errNoFactor:
    "Two-step sign-in isn't set up for this account, so it can't open the portal. Write to {email} for help.",
  errSessionEnded: "That took too long. Sign in again.",

  // Why the sign-in page is showing
  noticeIdle: "You were signed out after 12 hours without activity.",
  noticeEnded: "Your session ended. Sign in again to continue.",
  noticeOut: "You're signed out.",
  noticeCodes: "That was 5 wrong codes, so we stopped there. Sign in again to get a fresh start.",
  lockedTitle: "Too many wrong codes",
  lockedHelp:
    "Your password is fine. Sign in again and enter the newest code from your app. Lost your authenticator? Write to",
  signInAgain: "Sign in again",
  noticeOutLocal:
    "You're signed out on this device. We couldn't reach our server to end the session there too; it ends on its own within 12 hours.",

  // Shell
  navLabel: "Portal",
  navOrders: "Orders",
  signOut: "Sign out",
  signingOut: "Signing out…",

  // Landing
  welcomeTitle: "You're signed in",
  welcomeBody:
    "Code accepted. You stay signed in on this browser until 12 hours pass without activity.",
  loading: "Loading your store…",
  storeLabel: "Store",
  status_applied: "Application received",
  status_under_review: "Under review",
  status_approved: "Live",
  status_paused: "Paused by Hey Dovo",
  status_rejected: "Not approved",
  status_closed: "Closed",
  locationPaused: "New orders paused",
  queueTitle: "Orders",
  queueEmptyTitle: "Your orders will show here soon",
  queueEmptyBody:
    "Until then, keep running them by text: Dovo texts each new order to your phone, and you answer there.",
  reviewBody: "We're checking your documents. This usually takes 1 to 2 business days.",
  pausedBody:
    "New orders are off while Hey Dovo looks into something. Write to {email} to talk to us.",
  rejectedBody: "Your application wasn't approved. Write to {email} if you have questions.",
  closedBody: "This store is closed on Hey Dovo. Write to {email} if this isn't right.",
  loadFailedTitle: "We can't reach your store right now",
  loadFailedBody: "Nothing has changed. Check your connection and try again.",
  tryAgain: "Try again",
  noStoreTitle: "This sign-in isn't linked to a store yet",
  noStoreBody:
    "If you've applied, we'll write when your store is ready. If you think this is wrong, write to {email}.",
};

export type Messages = typeof en;

const fr: Messages = {
  languageLabel: "Langue",
  skipToContent: "Aller au contenu",

  signInTitle: `Quel est votre courriel${NBSP}?`,
  emailLabel: "Courriel",
  continueButton: "Continuer",
  passwordTitle: "Entrez votre mot de passe",
  changeEmail: "Modifier",
  changeEmailLabel: "Modifier le courriel",
  passwordLabel: "Mot de passe",
  signInButton: "Se connecter",
  trouble: `Un problème pour vous connecter${NBSP}? Écrivez à`,

  codeTitle: "Entrez le code à 6 chiffres de votre application d'authentification",
  codeLabel: "Code à 6 chiffres",
  codeHint: "Le code change toutes les 30 secondes.",
  verifyButton: "Vérifier le code",
  otherAccount: "Utiliser un autre compte",
  lostDevice: `Téléphone ou application d'authentification perdu${NBSP}? Le soutien confirme votre identité avant de réinitialiser la connexion en deux étapes. Écrivez à`,

  errCredentials:
    "Ce courriel et ce mot de passe ne correspondent pas. Vérifiez les deux et réessayez.",
  errCode: `Ce code n'a pas fonctionné. Les codes changent toutes les 30 secondes${NBSP}: entrez le plus récent.`,
  errCodeFormat: "Entrez les 6 chiffres de votre application d'authentification.",
  errFields: "Entrez votre courriel et votre mot de passe.",
  errEmail: "Entrez votre adresse courriel.",
  errEmailFormat: "Cette adresse courriel semble incomplète. Vérifiez-la et réessayez.",
  errPassword: "Entrez votre mot de passe.",
  errCaptcha: "Nous n'avons pas pu confirmer que cette connexion vient d'une personne. Réessayez.",
  errRateLimited: "Trop d'essais. Attendez quelques minutes, puis réessayez.",
  errUnavailable:
    "Nous ne pouvons pas vérifier votre connexion pour le moment. Réessayez dans une minute.",
  errNoFactor:
    "La connexion en deux étapes n'est pas configurée pour ce compte, qui ne peut donc pas ouvrir le portail. Écrivez à {email} pour obtenir de l'aide.",
  errSessionEnded: "Le délai est dépassé. Connectez-vous de nouveau.",

  noticeIdle: `Vous avez été déconnecté après 12${NBSP}heures sans activité.`,
  noticeEnded: "Votre session a pris fin. Connectez-vous de nouveau pour continuer.",
  noticeOut: "Vous êtes déconnecté.",
  noticeCodes: `Cinq codes erronés${NBSP}: nous nous sommes arrêtés là. Connectez-vous de nouveau pour repartir à zéro.`,
  lockedTitle: "Trop de codes erronés",
  lockedHelp: `Votre mot de passe est bon. Connectez-vous de nouveau et entrez le code le plus récent de votre application. Application d'authentification perdue${NBSP}? Écrivez à`,
  signInAgain: "Se connecter de nouveau",
  noticeOutLocal: `Vous êtes déconnecté sur cet appareil. Nous n'avons pas pu joindre notre serveur pour fermer la session de son côté${NBSP}; elle prendra fin d'elle-même d'ici 12${NBSP}heures.`,

  navLabel: "Portail",
  navOrders: "Commandes",
  signOut: "Se déconnecter",
  signingOut: "Déconnexion…",

  welcomeTitle: "Vous êtes connecté",
  welcomeBody: `Code accepté. Vous restez connecté sur ce navigateur jusqu'à 12${NBSP}heures sans activité.`,
  loading: "Chargement de votre commerce…",
  storeLabel: "Commerce",
  status_applied: "Demande reçue",
  status_under_review: "En cours d'examen",
  status_approved: "En ligne",
  status_paused: "En pause par Hey Dovo",
  status_rejected: "Non approuvé",
  status_closed: "Fermé",
  locationPaused: "Nouvelles commandes en pause",
  queueTitle: "Commandes",
  queueEmptyTitle: "Vos commandes s'afficheront ici bientôt",
  queueEmptyBody: `D'ici là, continuez par texto${NBSP}: Dovo texte chaque nouvelle commande à votre téléphone, et vous répondez là.`,
  reviewBody: "Nous vérifions vos documents. Cela prend généralement 1 à 2 jours ouvrables.",
  pausedBody:
    "Les nouvelles commandes sont arrêtées pendant que Hey Dovo vérifie quelque chose. Écrivez à {email} pour nous parler.",
  rejectedBody:
    "Votre demande n'a pas été approuvée. Écrivez à {email} si vous avez des questions.",
  closedBody: "Ce commerce est fermé sur Hey Dovo. Écrivez à {email} si ce n'est pas exact.",
  loadFailedTitle: "Nous ne pouvons pas joindre votre commerce pour le moment",
  loadFailedBody: "Rien n'a changé. Vérifiez votre connexion et réessayez.",
  tryAgain: "Réessayer",
  noStoreTitle: "Cette connexion n'est encore liée à aucun commerce",
  noStoreBody:
    "Si vous avez fait une demande, nous vous écrirons quand votre commerce sera prêt. Si vous pensez qu'il s'agit d'une erreur, écrivez à {email}.",
};

export const MESSAGES: Readonly<Record<Lang, Messages>> = { en, fr };

/** The support address the copy names. */
export const SUPPORT_EMAIL = "support@heydovo.com";

/** `{name}` placeholders filled in. */
export function fill(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

const ERRORS: Readonly<Record<string, keyof Messages>> = {
  INVALID_CREDENTIALS: "errCredentials",
  CODE_INVALID: "errCode",
  CAPTCHA_FAILED: "errCaptcha",
  RATE_LIMITED: "errRateLimited",
  TWO_FACTOR_REQUIRED: "errNoFactor",
  SESSION_INVALID: "errSessionEnded",
  VALIDATION_FAILED: "errFields",
};

/** What the page says for a refusal code; anything unknown reads as "try again in a minute". */
export function errorText(lang: Lang, code: string): string {
  const key = Object.hasOwn(ERRORS, code) ? ERRORS[code] : undefined;
  return fill(MESSAGES[lang][key ?? "errUnavailable"], { email: SUPPORT_EMAIL });
}

const NOTICES = {
  idle: "noticeIdle",
  ended: "noticeEnded",
  out: "noticeOut",
  codes: "noticeCodes",
  "out-local": "noticeOutLocal",
} as const;

/** Why the sign-in page is showing (`?r=`), or nothing for a reason it does not know. */
export function noticeText(lang: Lang, reason: string | undefined): string | undefined {
  if (reason === undefined || !Object.hasOwn(NOTICES, reason)) return undefined;
  return MESSAGES[lang][NOTICES[reason as keyof typeof NOTICES]];
}

/** The vendor's status in words (no status colours, the direction's L4). */
export function statusText(lang: Lang, status: string): string {
  const key = `status_${status}` as keyof Messages;
  return Object.hasOwn(MESSAGES[lang], key) ? MESSAGES[lang][key] : status;
}
