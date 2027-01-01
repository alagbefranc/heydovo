// Hey Dovo coming-soon preview. Static files from site-build/ via ASSETS.
// 301s: /groceries -> /stores, /fr/epicerie -> /fr/commerces.
// Every response includes X-Robots-Tag: noindex, nofollow.
const MOVED = {
  "/groceries": "/stores",
  "/fr/epicerie": "/fr/commerces",
};

export default {
  async fetch(req, env) {
    const robots = { "X-Robots-Tag": "noindex, nofollow" };
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: robots });
    }
    const url = new URL(req.url);
    const bare = decodeURIComponent(url.pathname)
      .replace(/\/index\.html$/, "")
      .replace(/\/+$/, "");
    if (MOVED[bare]) {
      return new Response(null, {
        status: 301,
        headers: { Location: MOVED[bare] + url.search, ...robots },
      });
    }
    const res = await env.ASSETS.fetch(req);
    const headers = new Headers(res.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
