import type { ReactNode } from "react";
import { encode } from "uqr";

/**
 * The QR code's modules as one SVG path, made on the server with `uqr` (D-067). Safe by
 * construction: the path holds only the letters M, h, v, z and integers computed from uqr's boolean
 * matrix, so no text from the encoded URL (or anywhere else) reaches the markup. Each row's runs of
 * dark modules become one rectangle (`M x y h n v 1 h -n z`).
 */
export function qrPath(text: string): { size: number; d: string } {
  // ECC "M" (15 % recovery) for a code printed small or photographed off a screen; a 4-module
  // quiet zone, as the QR specification asks.
  const qr = encode(text, { ecc: "M", border: 4 });
  const parts: string[] = [];
  qr.data.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] === true) {
        const start = x;
        while (x < row.length && row[x] === true) x += 1;
        const run = x - start;
        parts.push(`M${String(start)} ${String(y)}h${String(run)}v1h-${String(run)}z`);
      } else {
        x += 1;
      }
    }
  });
  return { size: qr.size, d: parts.join("") };
}

/**
 * The QR code as an inline SVG element (no `<img>` data URI and no inline style: the CSP stays
 * `img-src 'self' data:` and `style-src 'self'`). Black on white with its quiet zone; the colours
 * are presentation attributes, which the style CSP does not govern. `label` is its accessible name
 * (research.md §8.6: say where it leads).
 */
export function QrCode({ url, label }: { url: string; label: string }): ReactNode {
  const { size, d } = qrPath(url);
  return (
    <svg
      className="qr__code"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      width={200}
      height={200}
      shapeRendering="crispEdges"
      focusable="false"
    >
      <rect width={size} height={size} fill="#FFFFFF" />
      <path d={d} fill="#0F0F0F" />
    </svg>
  );
}
