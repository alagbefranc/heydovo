import { base64Bytes, productImageTypeOf } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { cloudflarePictures, plainJpeg, r2Photos } from "../src/adapters";
import { must } from "./helpers";
import { CLEAR_PNG, PHONE_JPEG, WEBP, WIDE_PNG } from "./pictures";

/**
 * The real bindings of wrangler.jsonc, as Wrangler runs them locally: R2, and the Cloudflare Images
 * simulator (it reads and resizes for real, and ignores the quality and the background colour).
 */

const pictures = cloudflarePictures(env.IMAGES);
const encode = async (text: string) => must(await pictures.encode(base64Bytes(text)));
const info = async (bytes: Uint8Array) =>
  env.IMAGES.info(must(new Response(bytes).body) as ReadableStream<Uint8Array>);
const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

describe("cloudflarePictures (Cloudflare Images)", () => {
  it("a phone's JPEG: new JPEGs, without the camera and the place written in it", async () => {
    const sent = base64Bytes(PHONE_JPEG);
    expect(text(sent)).toContain("SecretCam");
    const { large, small } = await encode(PHONE_JPEG);
    for (const copy of [large, small]) {
      expect(productImageTypeOf(copy)).toBe("image/jpeg");
      expect(text(copy)).not.toMatch(/SecretCam|Exif/);
    }
    expect(await info(small)).toMatchObject({ width: 320, height: 320 });
  });

  it("a copy that comes back with the camera and the place is stripped of them here", async () => {
    // The local simulator drops them; nothing in the binding lets us ask the real service to.
    const kept = {
      input: () => ({
        transform: () => ({
          output: () => Promise.resolve({ response: () => new Response(base64Bytes(PHONE_JPEG)) }),
        }),
      }),
    } as unknown as ImagesBinding;
    const { large, small } = must(await cloudflarePictures(kept).encode(base64Bytes(CLEAR_PNG)));
    for (const copy of [large, small]) {
      expect(text(copy)).not.toMatch(/SecretCam|Exif/);
      expect(await info(copy)).toMatchObject({ format: "image/jpeg", width: 60, height: 40 });
    }
  });

  it("a wide picture is made at most 1600 across, its shape kept; a small one is not enlarged", async () => {
    expect(await info((await encode(WIDE_PNG)).large)).toMatchObject({ width: 1600, height: 800 });
    expect(await info((await encode(WEBP)).large)).toMatchObject({ width: 60, height: 40 });
  });

  it("a PNG and a WebP become JPEGs too", async () => {
    for (const sent of [CLEAR_PNG, WEBP]) {
      const { large, small } = await encode(sent);
      expect([productImageTypeOf(large), productImageTypeOf(small)]).toEqual([
        "image/jpeg",
        "image/jpeg",
      ]);
    }
  });

  it("bytes that only start like a picture are not one (undefined, not a failure)", async () => {
    const start = base64Bytes(PHONE_JPEG).slice(0, 24);
    await expect(pictures.encode(start)).resolves.toBeUndefined();
  });

  it("the service failing is thrown on, with its number", async () => {
    const failing = {
      input: () => ({
        transform: () => ({
          output: () => Promise.reject(Object.assign(new Error("limit"), { code: 9422 })),
        }),
      }),
    } as unknown as ImagesBinding;
    await expect(cloudflarePictures(failing).encode(base64Bytes(CLEAR_PNG))).rejects.toMatchObject({
      code: 9422,
    });
  });
});

describe("plainJpeg", () => {
  const segment = (marker: number, body: string) => {
    const bytes = new TextEncoder().encode(body);
    return [0xff, marker, (bytes.length + 2) >> 8, (bytes.length + 2) & 0xff, ...bytes];
  };
  const START = [0xff, 0xd8];
  const TABLE = segment(0xdb, "table");
  // Entropy-coded data: a stuffed FF 00 and a restart marker are part of it, not the end.
  const SCAN = [...segment(0xda, "scan"), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd3, 0x56];
  const END = [0xff, 0xd9];
  const plain = (...parts: number[][]) => [...plainJpeg(Uint8Array.from(parts.flat()))];

  it("keeps the picture, its colours and nothing else a file can carry", () => {
    const jfif = segment(0xe0, "JFIF\0rest");
    const icc = segment(0xe2, "ICC_PROFILE\0rest");
    const adobe = segment(0xee, "Adobe\0rest");
    expect(
      plain(
        START,
        jfif,
        segment(0xe0, "JFXX\0thumbnail"),
        segment(0xe1, "Exif\0\0place"),
        segment(0xe1, "http://ns.adobe.com/xap/1.0/\0place"),
        icc,
        segment(0xe2, "MPF\0second picture"),
        segment(0xed, "Photoshop 3.0\0name"),
        adobe,
        segment(0xfe, "a comment"),
        TABLE,
        SCAN,
        segment(0xfe, "between scans"),
        SCAN,
        END,
        [0x50, 0x4b, 3, 4],
      ),
    ).toEqual([...START, ...jfif, ...icc, ...adobe, ...TABLE, ...SCAN, ...SCAN, ...END]);
  });

  it("anything that is not a whole JPEG is refused, never passed on", () => {
    for (const parts of [
      [],
      [[0x89, 0x50, 0x4e, 0x47]],
      [START],
      [START, TABLE],
      [START, TABLE, SCAN],
      [START, [0xff, 0xe1, 0xff, 0xff, 1]],
      [START, [0xff, 0xe1, 0, 1], END],
      [START, [0x12, 0x34], END],
    ]) {
      expect(() => plain(...parts)).toThrow();
    }
  });
});

describe("r2Photos (the private bucket)", () => {
  it("keeps, reads and removes; an unknown key is undefined", async () => {
    const photos = r2Photos(env.PRODUCT_IMAGES);
    await photos.put("vendors/a/1.jpg", Uint8Array.from([1, 2, 3]));
    expect(await photos.get("vendors/a/1.jpg")).toEqual(Uint8Array.from([1, 2, 3]));
    const held = await env.PRODUCT_IMAGES.head("vendors/a/1.jpg");
    expect(held?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(held?.customMetadata).toEqual({});
    await photos.delete(["vendors/a/1.jpg"]);
    expect(await photos.get("vendors/a/1.jpg")).toBeUndefined();
  });
});
