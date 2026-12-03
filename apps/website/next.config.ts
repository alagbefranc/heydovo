import { fileURLToPath } from "node:url";

import type { NextConfig } from "next";

import { assertLaunchReady } from "./src/config/launch";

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
};

export default nextConfig;
