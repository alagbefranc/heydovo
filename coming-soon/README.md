# Hey Dovo coming-soon site

Vite + React landing for [heydovo.com](https://heydovo.com), with 8 English and 8 French prerendered routes. This is a preview: pages send `noindex,nofollow` and the Worker adds `X-Robots-Tag: noindex, nofollow`.

## Develop

Needs Node 22+ (CI uses Node 24) and Python 3 with [Playwright](https://playwright.dev/python/) for prerender.

```bash
npm ci
npm run dev
```

## Build and prerender

```bash
npm ci
npm run typecheck
npm run build
bash scripts/setup-prerender.sh   # .venv + Playwright Chromium
npm run prerender                 # starts vite preview, writes site-build/, asserts 16 routes
```

CI also sets `PLAYWRIGHT_WITH_DEPS=1` so Playwright can install Ubuntu browser libraries.

`prerender.py` uses `$CHROME_PATH` if set, otherwise Playwright's Chromium. Set `CHROME_NO_SANDBOX=1` if the browser needs it (CI sets `CI=true`, which has the same effect).

## CI and deploy

- The monorepo workflow `.github/workflows/coming-soon.yml` runs on push and pull request when `coming-soon/**` or that workflow file changes. Its working directory is `coming-soon/`: `npm ci`, typecheck, build, Playwright Chromium (`PLAYWRIGHT_WITH_DEPS=1` via `scripts/setup-prerender.sh`), then `npm run prerender` (the 16-route assert).
- No deploy workflow is included in this repository, and deploy stays off. Do not add a wrangler deploy job, do not run `wrangler deploy`, and do not commit a `CLOUDFLARE_API_TOKEN`. `wrangler.toml` and `deploy/` are notes only. See `deploy/README.md`.

The wrangler Worker preserves `/groceries` → `/stores` and `/fr/epicerie` → `/fr/commerces` 301s, and sets `X-Robots-Tag` on every response.
