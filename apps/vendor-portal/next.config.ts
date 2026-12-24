import { fileURLToPath } from "node:url";

import type { NextConfig } from "next";

import { isBuildEnvironment } from "./src/config/environment";
import { siteKeyProblem } from "./src/config/site-key";
import { pageExtensions } from "./src/config/test-pages";

// The build names its environment (ENVIRONMENT=local, staging or production; `next dev` is local),
// fail closed, as the secure pages' (apps/website/CLAUDE.md "Build stamp").
const environment =
  process.env["ENVIRONMENT"] ?? (process.env.NODE_ENV === "development" ? "local" : undefined);
if (process.env.NODE_ENV !== "test" && !isBuildEnvironment(environment)) {
  throw new Error("Set ENVIRONMENT to local, staging or production to build the vendor portal");
}

// No Turnstile site key, no sign-in: a staging or production build is refused.
const siteKey = siteKeyProblem(environment, process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY);
if (siteKey !== undefined) throw new Error(siteKey);

/** The monorepo root: Turbopack and file tracing must see packages/ui and the pnpm store. */
const workspaceRoot = fileURLToPath(new URL("../..", import.meta.url));

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  pageExtensions: pageExtensions(environment, process.env["VP_TEST_PAGES"]),
  env: {
    HEYDOVO_BUILD_ENVIRONMENT: environment ?? "",
    // Kept in the build's output too, where scripts/build-stamp.mjs reads it for the Worker.
    NEXT_PUBLIC_VP_EARNINGS_ENABLED: process.env["NEXT_PUBLIC_VP_EARNINGS_ENABLED"] ?? "",
  },
  transpilePackages: ["@heydovo/ui"],
  turbopack: { root: workspaceRoot },
  outputFileTracingRoot: workspaceRoot,
  images: { unoptimized: true },
  productionBrowserSourceMaps: false,
};

export default nextConfig;
