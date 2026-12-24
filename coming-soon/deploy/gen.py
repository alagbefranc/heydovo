"""Generate worker.js + deploy.js (for the Cloudflare connector's execute) from site-build/.

Legacy path: the live preview was first uploaded by embedding assets as Worker
data modules because the Cloudflare MCP connector could not do a static-assets
upload. The intended path now is `wrangler deploy` (see wrangler.toml and
deploy/worker.js). This script is kept for reference.

Output is written to deploy/embedded/ (gitignored). Do not commit deploy.js.
"""
import os, base64, json, gzip
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'site-build')
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'embedded')
TYPES = {'.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
         '.ttf': 'font/ttf', '.jpg': 'image/jpeg', '.png': 'image/png', '.avif': 'image/avif', '.ico': 'image/x-icon', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8'}
if not os.path.isdir(SRC):
    raise SystemExit(f'site-build/ is missing; run npm run build && npm run prerender first (looked in {SRC})')
os.makedirs(OUT, exist_ok=True)
files = []
for rootdir, _, fs in os.walk(SRC):
    for f in sorted(fs):
        full = os.path.join(rootdir, f); files.append(('/' + os.path.relpath(full, SRC), full))
files.sort()
imports = '\n'.join(f'import m{i} from "./a{i}.bin";' for i in range(len(files)))
table = ',\n'.join(f'  {json.dumps(p)}: [m{i}, {json.dumps(TYPES[os.path.splitext(p)[1]])}]' for i, (p, _) in enumerate(files))
worker = f'''// Hey Dovo coming-soon PREVIEW v3 (multi-page). Static files only; no form backend, no storage, noindex.
{imports}
const FILES = {{
{table}
}};
const MOVED = {{'/groceries': '/stores', '/fr/epicerie': '/fr/commerces'}};
function find(p) {{
  if (FILES[p]) return [p, FILES[p]];
  const dir = p.endsWith('/') ? p : p + '/';
  if (FILES[dir + 'index.html']) return [dir + 'index.html', FILES[dir + 'index.html']];
  return [p, null];
}}
export default {{
  async fetch(req) {{
    const url = new URL(req.url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', {{status: 405}});
    const bare = decodeURIComponent(url.pathname).replace(/\/index\.html$/, '').replace(/\/+$/, '');
    if (MOVED[bare]) return new Response(null, {{status: 301, headers: {{'Location': MOVED[bare] + url.search, 'X-Robots-Tag': 'noindex, nofollow'}}}});
    const [path, hit] = find(decodeURIComponent(url.pathname));
    if (!hit) return new Response('Not found', {{status: 404, headers: {{'X-Robots-Tag': 'noindex, nofollow', 'Content-Type': 'text/plain; charset=utf-8'}}}});
    const [body, type] = hit;
    const headers = {{'Content-Type': type, 'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=300'}};
    return new Response(req.method === 'HEAD' ? null : body, {{headers}});
  }}
}};
'''
open(os.path.join(OUT, 'worker.js'), 'w').write(worker)
parts = ',\n'.join(json.dumps([f'a{i}.bin', base64.b64encode(gzip.compress(open(full, 'rb').read(), 9, mtime=0)).decode()]) for i, (_, full) in enumerate(files))
deploy = f'''async () => {{
  // Parts are gzip+base64 to fit the connector's 4 MB request cap; inflated here before upload.
  const b64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const gunzip = async (u8) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const parts = [
{parts}
];
  const worker = {json.dumps(worker)};
  const metadata = {{ main_module: "worker.js", compatibility_date: "2026-11-01", bindings: [] }};
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], {{ type: "application/json" }}));
  form.append("worker.js", new Blob([worker], {{ type: "application/javascript+module" }}), "worker.js");
  let total = 0;
  for (const [name, data] of parts) {{ const raw = await gunzip(b64(data)); total += raw.byteLength; form.append(name, new Blob([raw], {{ type: "application/octet-stream" }}), name); }}
  const up = await cloudflare.request({{ method: "PUT", path: `/accounts/${{accountId}}/workers/scripts/heydovo-preview`, body: form }});
  const sd = await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/workers/scripts/heydovo-preview/subdomain`, body: {{ enabled: true, previews_enabled: false }} }});
  return {{ uploaded: up.success, id: up.result?.id, subdomain: sd.result, errors: up.errors, files: parts.length, bytes: total }};
}}
'''
open(os.path.join(OUT, 'deploy.js'), 'w').write(deploy)
print(len(files), 'files; deploy.js', os.path.getsize(os.path.join(OUT, 'deploy.js')) // 1024, 'KB; wrote', OUT)
for p, _ in files: print(' ', p)
