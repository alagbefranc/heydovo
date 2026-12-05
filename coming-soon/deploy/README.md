# Hey Dovo preview deploy

Notes from the first preview upload, plus the wrangler-based path this repo uses.

## Live target

- Cloudflare Worker `heydovo-preview` (account id not stored in this public repo; set `CLOUDFLARE_ACCOUNT_ID` at deploy time).
- workers.dev: https://heydovo-preview.edgemail.workers.dev
- Custom domains `heydovo.com` and `www.heydovo.com` were attached later; wrangler route entries stay commented in `wrangler.toml` until an approved deploy.
- Static only: no form backend. `noindex,nofollow` meta plus an `X-Robots-Tag` header.
- 301s: `/groceries` → `/stores`, `/fr/epicerie` → `/fr/commerces`. `/x` and `/x/` both serve `/x/index.html`; unknown paths are 404.

## Intended deploy (wrangler, currently off)

Run these from `coming-soon/` (this folder). They are notes only.

1. `npm ci && npm run typecheck && npm run build && npm run prerender`
2. `npx wrangler deploy` with `wrangler.toml` and `deploy/worker.js`, assets from `site-build/`.
3. No deploy workflow is included in this repository, and deploy stays off. There is no `.github/workflows/deploy.yml`. Do not add one, and do not run `wrangler deploy`, until Francis sets `CLOUDFLARE_API_TOKEN` himself and confirms a deploy. Do not put a token in the repo.

## Legacy generator (`gen.py`)

The first preview was uploaded by embedding assets as Worker data modules (`worker.js` + `deploy.js`). Pages / Workers static-assets upload was not used because the Cloudflare MCP connector could not send the short-lived upload JWT.

- Rebuild: `npm run build && npm run prerender`, then `python3 deploy/gen.py`.
- Output goes to `deploy/embedded/` (gitignored). Do not commit `deploy.js`.
- The generated script was meant to be executed through the connector, not wrangler.

This path is kept for reference only. Prefer wrangler once deploy is enabled.
