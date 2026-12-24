/**
 * A picked photo made ready to send (D-210), in the browser: turned the right way up, no larger than
 * the service keeps, on white (a PNG's clear parts would come out black) and saved again as a JPEG,
 * which also leaves behind what the camera wrote in the file, the place included. A `data:` URL: the
 * page's policy shows those and no `blob:`.
 */
import { PHOTO_SIDE, fitWithin } from "./catalogue";

const QUALITY = 0.85;

/** Undefined when this browser cannot open the file as a picture. */
export async function readyPhoto(file: Blob): Promise<string | undefined> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return undefined;
  }
  const { width, height } = fitWithin(bitmap.width, bitmap.height, PHOTO_SIDE);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const pen = canvas.getContext("2d");
  if (pen !== null) {
    pen.fillStyle = "white";
    pen.fillRect(0, 0, width, height);
    pen.drawImage(bitmap, 0, 0, width, height);
  }
  bitmap.close();
  const url = pen === null ? "" : canvas.toDataURL("image/jpeg", QUALITY);
  return url.startsWith("data:image/jpeg;base64,") ? url : undefined;
}
