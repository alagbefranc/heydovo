// vendor-service and user-service as Wrangler bundles them, for test/integration (the named
// exception of D-126 item 2). `--dry-run` uploads nothing, and the child gets no Cloudflare
// credentials: no CLOUDFLARE_, CF_ or WRANGLER_ variable and a home with no `wrangler login`.
//   node scripts/bundle-workers.mjs <repository root> <out folder>
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const [root, work] = process.argv.slice(2);
const env = { ...process.env, CI: "1", HOME: work, XDG_CONFIG_HOME: work };
for (const name of Object.keys(env)) {
  if (/^(?:CLOUDFLARE_|CF_|WRANGLER_)/.test(name)) Reflect.deleteProperty(env, name);
}
Reflect.set(env, "WRANGLER_SEND_METRICS", "false");
for (const service of ["vendor-service", "user-service"]) {
  execFileSync(
    join(root, "services/notification-service/node_modules/.bin/wrangler"),
    [
      "deploy",
      "--dry-run",
      "--outdir",
      join(work, service),
      "--config",
      join(root, "services", service, "wrangler.jsonc"),
    ],
    { cwd: work, env, stdio: ["ignore", "ignore", "inherit"] },
  );
}
