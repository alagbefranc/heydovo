import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import { LEGAL_DOCUMENTS } from "../src/content/legal";
import { LEGAL_UI, SECURITY, START, STOP } from "../src/content/pages";
import { OG_IMAGES } from "../src/lib/seo";

/**
 * Every character the copy uses is in the self-hosted font files (packages/ui/fonts, Google Fonts'
 * "latin" subset), so nothing falls back to another face mid-word. Reads the WOFF2 files' own cmap
 * (Brotli from node:zlib); this is what showed the subset has U+00A0 but not the narrow U+202F.
 */

const TAGS = ["cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm"];
const GLYF = 10;
const LOCA = 11;

function readBase128(buf: Buffer, at: { i: number }): number {
  let value = 0;
  for (let n = 0; n < 5; n += 1) {
    const byte = buf[at.i] ?? 0;
    at.i += 1;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
  }
  throw new Error("bad UIntBase128");
}

/** The code points a WOFF2 file's cmap maps to a glyph (formats 4 and 12). */
function codepoints(file: string): Set<number> {
  const buf = readFileSync(file);
  expect(buf.toString("latin1", 0, 4)).toBe("wOF2");
  const numTables = buf.readUInt16BE(12);
  const at = { i: 48 };
  const tables: { tag: string; length: number }[] = [];
  for (let t = 0; t < numTables; t += 1) {
    const flags = buf[at.i] ?? 0;
    at.i += 1;
    const index = flags & 0x3f;
    let tag = TAGS[index] ?? `#${String(index)}`;
    if (index === 63) {
      tag = buf.toString("latin1", at.i, at.i + 4);
      at.i += 4;
    }
    const version = (flags >> 6) & 3;
    const original = readBase128(buf, at);
    const transformed = index === GLYF || index === LOCA ? version === 0 : version !== 0;
    tables.push({ tag, length: transformed ? readBase128(buf, at) : original });
  }
  const data = brotliDecompressSync(buf.subarray(at.i, at.i + buf.readUInt32BE(20)));
  let offset = 0;
  let cmap: Buffer | undefined;
  for (const table of tables) {
    if (table.tag === "cmap") cmap = data.subarray(offset, offset + table.length);
    offset += table.length;
  }
  if (cmap === undefined) throw new Error("no cmap");
  const found = new Set<number>();
  for (let r = 0; r < cmap.readUInt16BE(2); r += 1) {
    const sub = cmap.readUInt32BE(4 + r * 8 + 4);
    const format = cmap.readUInt16BE(sub);
    if (format === 4) {
      const segX2 = cmap.readUInt16BE(sub + 6);
      const ends = sub + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s += 1) {
        const end = cmap.readUInt16BE(ends + 2 * s);
        const start = cmap.readUInt16BE(starts + 2 * s);
        const delta = cmap.readInt16BE(deltas + 2 * s);
        const rangeOffset = cmap.readUInt16BE(ranges + 2 * s);
        for (let c = start; c <= end && c !== 0xffff; c += 1) {
          let glyph =
            rangeOffset === 0
              ? (c + delta) & 0xffff
              : cmap.readUInt16BE(ranges + 2 * s + rangeOffset + 2 * (c - start));
          if (rangeOffset !== 0 && glyph !== 0) glyph = (glyph + delta) & 0xffff;
          if (glyph !== 0) found.add(c);
        }
      }
    } else if (format === 12) {
      for (let g = 0; g < cmap.readUInt32BE(sub + 12); g += 1) {
        const first = cmap.readUInt32BE(sub + 16 + g * 12);
        const last = cmap.readUInt32BE(sub + 20 + g * 12);
        const glyph = cmap.readUInt32BE(sub + 24 + g * 12);
        for (let c = first; c <= last; c += 1) if (glyph + (c - first) !== 0) found.add(c);
      }
    }
  }
  return found;
}

/** Every string in a copy object (React nodes included). */
function leaves(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((v) => leaves(v, seen));
}

const FONTS = ["funnel-sans-latin.woff2", "funnel-display-latin.woff2"].map((name) =>
  fileURLToPath(new URL(`../../../packages/ui/fonts/${name}`, import.meta.url)),
);

describe("the font files cover the copy", () => {
  const copy = leaves([
    en,
    fr,
    START,
    LEGAL_UI,
    SECURITY,
    STOP,
    OG_IMAGES,
    LEGAL_DOCUMENTS.map((d) => [d.meta, d.text]),
  ]).join("");
  const used = new Set<number>();
  for (let i = 0; i < copy.length;) {
    const c = copy.codePointAt(i) ?? 0;
    if (c >= 0x20) used.add(c);
    i += c > 0xffff ? 2 : 1;
  }

  it.each(FONTS)("%s has a glyph for every character used", (file) => {
    const cmap = codepoints(file);
    const missing = [...used]
      .filter((c) => !cmap.has(c))
      .map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")} ${String.fromCodePoint(c)}`);
    expect(missing).toEqual([]);
  });

  it.each(FONTS)("%s has U+00A0 but not the narrow U+202F (so French uses U+00A0)", (file) => {
    const cmap = codepoints(file);
    expect(cmap.has(0xa0)).toBe(true);
    expect(cmap.has(0x202f)).toBe(false);
    expect(used.has(0x202f)).toBe(false);
  });
});
