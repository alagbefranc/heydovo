import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { DRAWINGS, PHOTOS } from "../src/lib/photos";
import { OG_IMAGES } from "../src/lib/seo";

/**
 * The pre-sized files in public/images (scripts/presize-images.py): every photograph and drawing
 * the page names exists at the size the markup declares, the drawings are transparent, and no file
 * there is left unused.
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

describe("photographs", () => {
  it.each(Object.entries(PHOTOS))(
    "%s: every width exists at the declared aspect, under 100 KB",
    (_name, photo) => {
      const files = photo.srcSet.split(", ").map((entry) => {
        const [path = "", descriptor = ""] = entry.split(" ");
        return { path, width: Number(descriptor.replace(/w$/, "")) };
      });
      expect(files[0]?.path).toBe(photo.src);
      for (const file of files) {
        const bytes = read(file.path);
        const info = webpInfo(bytes);
        expect(info.width, file.path).toBe(file.width);
        expect(info.height, file.path).toBe(Math.round((file.width * photo.height) / photo.width));
        expect(bytes.length, file.path).toBeLessThan(100 * 1024);
      }
      // The declared size is the smallest file's, so the box is reserved exactly (CLS).
      expect(webpInfo(read(photo.src))).toMatchObject({
        width: photo.width,
        height: photo.height,
      });
    },
  );
});

describe("line drawings", () => {
  it.each(Object.entries(DRAWINGS))(
    "%s: a transparent file at twice its declared size, under 32 KB",
    (_name, drawing) => {
      const bytes = read(drawing.src);
      const info = webpInfo(bytes);
      expect(info).toEqual({ width: drawing.width * 2, height: drawing.height * 2, alpha: true });
      expect(Number.isInteger(drawing.width) && Number.isInteger(drawing.height)).toBe(true);
      // images-v2.md §2: never larger than 176 px.
      expect(Math.max(drawing.width, drawing.height)).toBeLessThanOrEqual(176);
      expect(bytes.length).toBeLessThan(32 * 1024);
    },
  );
});

describe("public/images", () => {
  it("holds only files the site uses", () => {
    const used = new Set<string>([
      ...Object.values(PHOTOS).flatMap((photo) =>
        photo.srcSet.split(", ").map((entry) => entry.split(" ")[0] ?? ""),
      ),
      ...Object.values(DRAWINGS).map((drawing) => drawing.src),
      ...Object.values(OG_IMAGES).map((image) => image.url),
    ]);
    const present = readdirSync(fileURLToPath(new URL("../public/images", import.meta.url))).map(
      (name) => `/images/${name}`,
    );
    expect(new Set(present)).toEqual(used);
  });
});
