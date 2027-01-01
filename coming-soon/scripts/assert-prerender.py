"""Assert site-build/ contains the 16 prerendered EN/FR routes."""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "site-build")

# Keep in sync with prerender.py PATHS (16 routes).
ROUTES = [
    "/",
    "/fr/",
    "/how-it-works",
    "/fr/comment-ca-marche",
    "/stores",
    "/fr/commerces",
    "/home-services",
    "/fr/services-a-domicile",
    "/safety",
    "/fr/securite",
    "/vendors",
    "/fr/commercants",
    "/faq",
    "/fr/faq",
    "/early-access",
    "/fr/acces-anticipe",
]


def out_file(path: str) -> str:
    p = path.strip("/")
    return os.path.join(OUT, p, "index.html") if p else os.path.join(OUT, "index.html")


def main() -> int:
    if not os.path.isdir(OUT):
        print(f"FAIL: {OUT} does not exist", file=sys.stderr)
        return 1
    missing = []
    empty = []
    for path in ROUTES:
        dest = out_file(path)
        if not os.path.isfile(dest):
            missing.append(f"{path} -> {dest}")
            continue
        size = os.path.getsize(dest)
        if size < 200:
            empty.append(f"{path} ({size} bytes)")
    extra = []
    for name in ("sitemap.xml", "robots.txt"):
        dest = os.path.join(OUT, name)
        if not os.path.isfile(dest):
            extra.append(name)
    if missing or empty or extra:
        if missing:
            print("FAIL: missing routes:", file=sys.stderr)
            for m in missing:
                print(f"  {m}", file=sys.stderr)
        if empty:
            print("FAIL: empty or tiny HTML:", file=sys.stderr)
            for m in empty:
                print(f"  {m}", file=sys.stderr)
        if extra:
            print("FAIL: missing files:", ", ".join(extra), file=sys.stderr)
        print(f"{len(ROUTES) - len(missing)}/{len(ROUTES)} routes present", file=sys.stderr)
        return 1
    print(f"OK: {len(ROUTES)} prerendered routes in site-build/")
    for path in ROUTES:
        dest = out_file(path)
        print(f"  {path}  ({os.path.getsize(dest)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
