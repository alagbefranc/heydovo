import type { PhotoStorage, Pictures } from "./deps";

/** This service's own bindings behind the interfaces of src/deps.ts (D-209). */

/** The longest side of the copy a customer is sent, and the side of the portal's small square. */
const LARGE_PX = 1600;
const SMALL_PX = 320;

/**
 * Cloudflare Images' errors that are about the picture sent, not the service: too many bytes, not
 * an image, more than 100 megapixels, a format it does not read, a broken file.
 * https://developers.cloudflare.com/images/reference/troubleshooting/
 */
const UNREADABLE: readonly unknown[] = [9402, 9412, 9413, 9520, 9523];

const latin = new TextDecoder("latin1");

/** Whether an application segment is part of the picture: JFIF, the colour profile, Adobe's colours. */
function partOfPicture(marker: number, body: Uint8Array): boolean {
  const starts = (name: string) => latin.decode(body.subarray(0, name.length)) === name;
  return (
    (marker === 0xe0 && starts("JFIF\0")) ||
    (marker === 0xe2 && starts("ICC_PROFILE\0")) ||
    (marker === 0xee && starts("Adobe"))
  );
}

/**
 * A JPEG with its picture and colours only: no EXIF or XMP (where the place and the camera are),
 * no comment, no other application's segment, nothing after its end. Cloudflare Images drops the
 * metadata by default, but its binding has no setting to ask for it, so it is not left to a default.
 * Throws on anything that is not a whole JPEG.
 */
export function plainJpeg(jpeg: Uint8Array): Uint8Array {
  const broken = () => new Error("not a whole JPEG");
  const at = (i: number): number => {
    const byte = jpeg[i];
    if (byte === undefined) throw broken();
    return byte;
  };
  if (at(0) !== 0xff || at(1) !== 0xd8) throw broken();
  const kept = [jpeg.subarray(0, 2)];
  let i = 2;
  for (;;) {
    if (at(i) !== 0xff) throw broken();
    const marker = at(i + 1);
    if (marker === 0xd9) {
      kept.push(jpeg.subarray(i, i + 2));
      break;
    }
    const length = (at(i + 2) << 8) | at(i + 3);
    let end = i + 2 + length;
    if (length < 2 || end > jpeg.length) throw broken();
    if (marker === 0xda) {
      // The scan's data runs to the next marker; FF 00 and the restarts (D0 to D7) are part of it.
      while (at(end) !== 0xff || at(end + 1) === 0 || (at(end + 1) & 0xf8) === 0xd0) end += 1;
    }
    const application = marker >= 0xe0 && marker <= 0xef;
    const drop =
      marker === 0xfe || (application && !partOfPicture(marker, jpeg.subarray(i + 4, end)));
    if (!drop) kept.push(jpeg.subarray(i, end));
    i = end;
  }
  const out = new Uint8Array(kept.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of kept) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Cloudflare Images as the re-encoder. The output is a new JPEG: the place, the camera and anything
 * hidden after the picture are not carried over (`plainJpeg` makes sure of it). JPEG because every
 * channel a customer reads on shows it (an MMS takes no WebP); white behind a transparent PNG.
 */
export function cloudflarePictures(images: ImagesBinding): Pictures {
  const copy = async (bytes: Uint8Array, transform: ImageTransform): Promise<Uint8Array> => {
    const source = new Response(bytes).body as ReadableStream<Uint8Array>;
    const result = await images
      .input(source)
      .transform(transform)
      .output({ format: "image/jpeg", quality: 82, background: "#ffffff" });
    return plainJpeg(new Uint8Array(await result.response().arrayBuffer()));
  };
  return {
    async encode(bytes) {
      try {
        // Together: the gateway waits 10 seconds for a write.
        const [large, small] = await Promise.all([
          copy(bytes, { width: LARGE_PX, height: LARGE_PX, fit: "scale-down" }),
          copy(bytes, { width: SMALL_PX, height: SMALL_PX, fit: "cover" }),
        ]);
        return { large, small };
      } catch (error) {
        if (UNREADABLE.includes((error as { code?: unknown }).code)) return undefined;
        throw error;
      }
    },
  };
}

/** The private `product-images` bucket: no file name and no metadata, only the type. */
export function r2Photos(bucket: R2Bucket): PhotoStorage {
  return {
    async put(key, bytes) {
      await bucket.put(key, bytes, { httpMetadata: { contentType: "image/jpeg" } });
    },
    async get(key) {
      const object = await bucket.get(key);
      return object === null ? undefined : new Uint8Array(await object.arrayBuffer());
    },
    async delete(keys) {
      await bucket.delete([...keys]);
    },
  };
}
