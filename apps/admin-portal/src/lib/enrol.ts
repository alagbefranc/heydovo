/** What `/auth/enrol/start` gives the page: the key, its `otpauth://` address, the QR picture. */
export interface Setup {
  secret: string;
  uri: string;
  qr: string | undefined;
}

export function setupOf({ secret, uri, qr }: Record<string, unknown>): Setup | undefined {
  if (typeof secret !== "string" || typeof uri !== "string") return undefined;
  // Only ever an authenticator address: the page's link must not open anything else.
  if (!uri.startsWith("otpauth://totp/")) return undefined;
  return { secret, uri, qr: typeof qr === "string" ? qr : undefined };
}

/** The key in groups of four, as authenticator apps show it. */
export const grouped = (secret: string): string => secret.replace(/(.{4})(?=.)/g, "$1 ");

/**
 * Supabase's QR picture as an image address. It is drawn as an `<img>` (the CSP's `img-src data:`
 * is there for this), never put into the page as markup, so nothing in it can run.
 */
export const qrSrc = (svg: string): string => `data:image/svg+xml,${encodeURIComponent(svg)}`;
