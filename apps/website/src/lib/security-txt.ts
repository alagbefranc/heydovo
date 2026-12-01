import { SECURITY_EMAIL, SECURITY_TXT_EXPIRES } from "../config/site";
import { PATHS } from "./paths";
import { absoluteUrl } from "./seo";

/**
 * `/.well-known/security.txt` (RFC 9116). Contact is security@heydovo.com (D-067; the owner adds its
 * Email Routing forward, and the launch claim `security-contact` blocks production until it is
 * confirmed); Expires is a fixed date less than a year ahead, renewed by hand
 * (test/seo-files.test.tsx fails within 30 days of it); Policy is the short disclosure note at /security; Canonical is the
 * production address the apex also redirects to (apps/website/CLAUDE.md "Hostnames").
 */
export function securityTxt(): string {
  return [
    `Contact: mailto:${SECURITY_EMAIL}`,
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    "Preferred-Languages: en, fr",
    `Canonical: ${absoluteUrl("/.well-known/security.txt")}`,
    `Policy: ${absoluteUrl(PATHS.en.security)}`,
    "",
  ].join("\n");
}
