import { fileURLToPath } from "node:url";

import type { NextConfig } from "next";

import { assertLaunchReady } from "./src/config/launch";
import { STATIC_SECURITY_HEADERS } from "./src/lib/security-headers";

// The honesty gate (src/config/launch.ts), fail closed: every build names its environment
// (ENVIRONMENT=local, staging or production; `next dev` counts as local), and a production build
// fails while a placeholder, a claim that is not yet true or a draft legal page remains.
const environment =
  process.env["ENVIRONMENT"] ?? (process.env.NODE_ENV === "development" ? "local" : undefined);
assertLaunchReady(environment);

/** The monorepo root: Turbopack and file tracing must see packages/ui and the pnpm store. */
const workspaceRoot = fileURLToPath(new URL("../..", import.meta.url));

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The build stamp (src/config/environment.ts): the environment this build was made for, inlined
  // as a literal. scripts/build-stamp.mjs copies it into the Worker, which refuses to serve when the
  // runtime ENVIRONMENT var differs (src/worker/build-stamp.ts).
  env: { HEYDOVO_BUILD_ENVIRONMENT: environment ?? "" },
  // packages/ui ships TypeScript source.
  transpilePackages: ["@heydovo/ui"],
  turbopack: { root: workspaceRoot },
  outputFileTracingRoot: workspaceRoot,
  // Photographs are pre-sized WebP files in public/images (D-066); no image optimizer runs.
  images: { unoptimized: true },
  // The same headers on static files when served by `next start`. On Cloudflare, static assets
  // never reach the Worker and take them from public/_headers instead; pages get them, plus the
  // per-request CSP, from src/middleware.ts.
  headers() {
    return Promise.resolve([
      {
        source: "/:path*",
        headers: Object.entries(STATIC_SECURITY_HEADERS).map(([key, value]) => ({ key, value })),
      },
    ]);
  },
};

export default nextConfig;
