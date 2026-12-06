import { fileURLToPath } from "node:url";

import type { NextConfig } from "next";

import { isBuildEnvironment } from "./src/config/environment";
import { LEGAL_VERSION, legalVersionProblem } from "./src/config/legal";
import { siteKeyProblem } from "./src/config/site-key";
import { publishableKeyProblem } from "./src/config/stripe-key";

// The build names its environment (ENVIRONMENT=local, staging or production; `next dev` is local),
// fail closed, as the website's (apps/website/CLAUDE.md "Build stamp").
const environment =
  process.env["ENVIRONMENT"] ?? (process.env.NODE_ENV === "development" ? "local" : undefined);
if (process.env.NODE_ENV !== "test" && !isBuildEnvironment(environment)) {
  throw new Error("Set ENVIRONMENT to local, staging or production to build the secure pages");
}

// The launch gate: no production build records consent to a Terms version that is not approved.
const legalProblem = legalVersionProblem(environment, LEGAL_VERSION);
if (legalProblem !== undefined) throw new Error(legalProblem);

// No Turnstile site key, no call from the page: a staging or production build is refused.
const siteKey = siteKeyProblem(environment, process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY);
if (siteKey !== undefined) throw new Error(siteKey);

// The pay page's Stripe key (D-152): one per build, a live key only in a production build.
const stripeKey = publishableKeyProblem(
  environment,
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
);
if (stripeKey !== undefined) throw new Error(stripeKey);

/** The monorepo root: Turbopack and file tracing must see packages/ui and the pnpm store. */
const workspaceRoot = fileURLToPath(new URL("../..", import.meta.url));

const nextConfig: NextConfig = {
  // Every page and asset under /l (apps/secure-pages/CLAUDE.md "Rules").
  basePath: "/l",
  reactStrictMode: true,
  poweredByHeader: false,
  env: { HEYDOVO_BUILD_ENVIRONMENT: environment ?? "" },
  transpilePackages: ["@heydovo/ui"],
  turbopack: { root: workspaceRoot },
  outputFileTracingRoot: workspaceRoot,
  images: { unoptimized: true },
  // No source of personal data leaves in a URL: the token is the path, nothing is in a query.
  productionBrowserSourceMaps: false,
};

export default nextConfig;
