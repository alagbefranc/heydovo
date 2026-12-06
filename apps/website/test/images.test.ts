import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CHAT_PHOTO, ICONS, MARKS, MASCOT } from "../src/lib/photos";
import { OG_IMAGES } from "../src/lib/seo";
import { decodePng } from "./png";

/**
 * The pre-sized files in public/images (scripts/presize-images.py): every mascot image, icon and
 * mark the page names exists at the size the markup declares, the mascot images are transparent,
 * and no file there is left unused.
 */

const PUBLIC = new URL("../public", import.meta.url);

function read(path: string): Buffer {
  return readFileSync(fileURLToPath(new URL(`.${path}`, `${PUBLIC.href}/`)));
}

interface WebpInfo {
  width: number;
  height: number;
  alpha: boolean;
}

/** Reads the canvas size and alpha flag from a WebP header (VP8, VP8L or VP8X). */
function webpInfo(bytes: Buffer): WebpInfo {
  expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
  expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
  const chunk = bytes.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    expect([bytes[23], bytes[24], bytes[25]]).toEqual([0x9d, 0x01, 0x2a]);
    return {
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
      alpha: false,
    };
  }
  if (chunk === "VP8L") {
    expect(bytes[20]).toBe(0x2f);
    const bits = bytes.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
      alpha: ((bits >>> 28) & 1) === 1,
    };
  }
  if (chunk === "VP8X") {
    return {
      width: bytes.readUIntLE(24, 3) + 1,
      height: bytes.readUIntLE(27, 3) + 1,
      alpha: ((bytes[20] ?? 0) & 0x10) !== 0,
    };
  }
  throw new Error(`Unknown WebP chunk ${chunk}`);
}

describe("mascot images (D-155)", () => {
  it.each(Object.entries(MASCOT))(
    "%s: a transparent file at twice its declared size, under 32 KB",
    (_name, image) => {
      const bytes = read(image.src);
      const info = webpInfo(bytes);
      expect(info).toEqual({ width: image.width * 2, height: image.height * 2, alpha: true });
      expect(Number.isInteger(image.width) && Number.isInteger(image.height)).toBe(true);
      expect(image.src).toMatch(new RegExp(`-${String(image.width * 2)}\\.webp$`));
      expect(bytes.length).toBeLessThan(32 * 1024);
    },
  );
});

describe("the photograph in the example conversation (D-155)", () => {
  it("is an opaque file at twice its declared size, under 40 KB", () => {
    const bytes = read(CHAT_PHOTO.src);
    expect(webpInfo(bytes)).toEqual({
      width: CHAT_PHOTO.width * 2,
      height: CHAT_PHOTO.height * 2,
      alpha: false,
    });
    expect(CHAT_PHOTO.src).toMatch(new RegExp(`-${String(CHAT_PHOTO.width * 2)}\\.webp$`));
    expect(bytes.length).toBeLessThan(40 * 1024);
  });
});

describe("channel icons (D-071)", () => {
  it.each(Object.entries(ICONS))(
    "%s: a transparent lossless file, square, at twice its declared size, under 12 KB",
    (_name, icon) => {
      const bytes = read(icon.src);
      expect(icon.src).toMatch(/-(\d+)\.webp$/);
      expect(Number(/-(\d+)\.webp$/.exec(icon.src)?.[1])).toBe(icon.width * 2);
      expect(webpInfo(bytes)).toEqual({
        width: icon.width * 2,
        height: icon.height * 2,
        alpha: true,
      });
      expect(icon.width).toBe(icon.height);
      // Lossless (VP8L), like the drawings: the line is never smeared by lossy compression.
      expect(bytes.toString("ascii", 12, 16)).toBe("VP8L");
      expect(bytes.length).toBeLessThan(12 * 1024);
    },
  );
});

describe("third-party marks: official files, never recoloured (docs/design/website/brand)", () => {
  const BRAND = new URL("../../../docs/design/website/brand/", import.meta.url);
  const master = (path: string): Buffer => readFileSync(fileURLToPath(new URL(path, BRAND)));

  it("shows WhatsApp's official glyph only scaled: every visible pixel is the file's own green", () => {
    const official = decodePng(master("whatsapp/Digital_Glyph_Green_RGB_2026.png"));
    const served = decodePng(read(MARKS.whatsapp.src));
    expect([served.width, served.height]).toEqual([
      MARKS.whatsapp.width * 2,
      MARKS.whatsapp.height * 2,
    ]);
    const coloursOf = (image: typeof served): Set<string> => {
      const colours = new Set<string>();
      for (let i = 0; i < image.data.length; i += 4) {
        if ((image.data[i + 3] ?? 0) > 0) {
          colours.add([image.data[i], image.data[i + 1], image.data[i + 2]].join(","));
        }
      }
      return colours;
    };
    // The official file is one flat colour, #25D366; the served one has exactly that colour.
    expect(coloursOf(official)).toEqual(new Set(["37,211,102"]));
    expect(coloursOf(served)).toEqual(new Set(["37,211,102"]));
    // Its shape: transparent corners, solid ring at the middle of the left edge.
    const alphaAt = (x: number, y: number): number =>
      served.data[(y * served.width + x) * 4 + 3] ?? 0;
    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(served.width - 1, 0)).toBe(0);
    expect(alphaAt(2, served.height / 2)).toBeGreaterThan(240);
    // Decoding two full PNGs is CPU work that takes about 1 s alone; CI runs every package's tests
    // at once, so the default 5 s ran out under load. The limit catches a hang, not slowness.
  }, 30_000);

  it("serves Muse's official mark byte for byte, with no script, link or style element", () => {
    const served = read(MARKS.muse.src);
    expect(served.equals(master("muse/app-squiggle.svg"))).toBe(true);
    const svg = served.toString("utf8");
    expect(svg).not.toMatch(/<script|<style|href=|<foreignObject|<image/i);
    // Its colour does not depend on a style attribute, which a CSP could drop: each gradient stop
    // also carries the colour as a presentation attribute.
    expect(svg.match(/<stop /g)).toHaveLength(3);
    expect(svg.match(/<stop [^>]*stop-color="#[0-9A-F]{6}"/g)).toHaveLength(3);
  });

  it("keeps the marks smaller than our own icons, so neither is the most prominent", () => {
    for (const mark of Object.values(MARKS)) {
      expect(mark.width).toBeLessThan(ICONS.text.width);
      expect(mark.height).toBeLessThan(ICONS.text.height);
    }
  });
});

describe("public/images", () => {
  it("holds only files the site uses", () => {
    const used = new Set<string>([
      ...Object.values(MASCOT).map((image) => image.src),
      CHAT_PHOTO.src,
      ...Object.values(ICONS).map((icon) => icon.src),
      ...Object.values(MARKS).map((mark) => mark.src),
      ...Object.values(OG_IMAGES).map((image) => image.url),
    ]);
    const present = readdirSync(fileURLToPath(new URL("../public/images", import.meta.url))).map(
      (name) => `/images/${name}`,
    );
    expect(new Set(present)).toEqual(used);
  });
});
