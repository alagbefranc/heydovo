import { defineCloudflareConfig } from "@opennextjs/cloudflare";

/** OpenNext for Cloudflare (D-066: full Next.js on Workers). No incremental cache: every page renders on request. */
export default defineCloudflareConfig({});
