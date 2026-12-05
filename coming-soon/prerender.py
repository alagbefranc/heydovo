"""Prerender every Hey Dovo route to its own HTML (v2).

Usage: start `npx vite preview --port 4173` against a fresh dist/, then
`python3 prerender.py`. Or run `npm run prerender` / `bash scripts/ci-prerender.sh`,
which starts the preview server, prerenders, and asserts the 16 routes.

Writes site-build/: a copy of dist/ + <route>/index.html snapshots + sitemap.xml + robots.txt.

Chrome: uses $CHROME_PATH if set, otherwise Playwright's bundled Chromium.
Set CHROME_NO_SANDBOX=1 (or CI=true) if the browser needs --no-sandbox.
"""
import asyncio, os, shutil
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
DIST, OUT = os.path.join(ROOT, 'dist'), os.path.join(ROOT, 'site-build')
ORIGIN = 'https://heydovo.com'
PREVIEW_ORIGIN = os.environ.get('PREVIEW_ORIGIN', 'http://127.0.0.1:4173')
PATHS = {  # keep in sync with src/site/i18n.ts
  'home': ('/', '/fr/'), 'how': ('/how-it-works', '/fr/comment-ca-marche'), 'stores': ('/stores', '/fr/commerces'),
  'services': ('/home-services', '/fr/services-a-domicile'), 'safety': ('/safety', '/fr/securite'), 'vendors': ('/vendors', '/fr/commercants'),
  'faq': ('/faq', '/fr/faq'), 'join': ('/early-access', '/fr/acces-anticipe')}

def out_file(path):
    p = path.strip('/')
    return os.path.join(OUT, p, 'index.html') if p else os.path.join(OUT, 'index.html')

def launch_options():
    opts = {}
    chrome = os.environ.get('CHROME_PATH')
    if chrome:
        opts['executable_path'] = chrome
    if os.environ.get('CHROME_NO_SANDBOX') or os.environ.get('CI'):
        opts['args'] = ['--no-sandbox', '--disable-dev-shm-usage']
    return opts

async def main():
    if not os.path.isdir(DIST):
        raise SystemExit(f'dist/ is missing; run `npm run build` first (looked in {DIST})')
    shutil.rmtree(OUT, ignore_errors=True); shutil.copytree(DIST, OUT)
    report = []
    async with async_playwright() as p:
        br = await p.chromium.launch(**launch_options())
        pg = await br.new_page(viewport={'width': 1440, 'height': 900})
        for pid, pair in PATHS.items():
            for path in pair:
                errs = []
                pg.on('pageerror', lambda e: errs.append(str(e)))
                await pg.goto(PREVIEW_ORIGIN + path); await pg.wait_for_load_state('networkidle'); await pg.wait_for_timeout(300)
                html = "<!doctype html>\n" + await pg.evaluate("document.documentElement.outerHTML")
                os.makedirs(os.path.dirname(out_file(path)), exist_ok=True)
                open(out_file(path), 'w').write(html)
                title = await pg.title(); h1 = await pg.locator('h1').count(); ld = await pg.locator('script[type="application/ld+json"]').count()
                canon = await pg.locator('link[rel=canonical]').get_attribute('href')
                report.append((path, title, h1, ld, canon, len(html), errs[:2]))
        await br.close()
    # sitemap with hreflang alternates
    urls = []
    for pid, (en, fr) in PATHS.items():
        for loc in (en, fr):
            urls.append(f'  <url><loc>{ORIGIN}{loc}</loc>'
                        f'<xhtml:link rel="alternate" hreflang="en-CA" href="{ORIGIN}{en}"/>'
                        f'<xhtml:link rel="alternate" hreflang="fr-CA" href="{ORIGIN}{fr}"/>'
                        f'<xhtml:link rel="alternate" hreflang="x-default" href="{ORIGIN}{en}"/></url>')
    open(os.path.join(OUT, 'sitemap.xml'), 'w').write('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' + '\n'.join(urls) + '\n</urlset>\n')
    # PREVIEW: block all crawling. At launch, swap to "Allow: /" and drop the robots meta in index.html.
    open(os.path.join(OUT, 'robots.txt'), 'w').write(f'# Preview build: not for indexing\nUser-agent: *\nDisallow: /\n\nSitemap: {ORIGIN}/sitemap.xml\n')
    for r in report: print(r)

asyncio.run(main())
