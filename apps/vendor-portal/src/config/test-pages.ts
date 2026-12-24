/** Next.js's own list. */
const PAGES = ["tsx", "ts", "jsx", "js"];

/**
 * The files that are pages in this build. One named `page.e2e.tsx` stands in for a page that is not
 * built yet, for the browser suites (`VP_TEST_PAGES=true`): only a local build can have it, so a
 * build for staging or production does not hold it at all.
 */
export function pageExtensions(environment: unknown, testPages: unknown): string[] {
  return environment === "local" && testPages === "true" ? [...PAGES, "e2e.tsx"] : PAGES;
}
