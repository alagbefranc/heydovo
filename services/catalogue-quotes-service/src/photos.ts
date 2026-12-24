import { base64Bytes, PRODUCT_IMAGES_MAX } from "@heydovo/contracts";
import type { catalogueQuotesMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { inScope, keyedWrite, mayWrite, vendorActor } from "./deps";
import type { Deps } from "./deps";
import { base64, hex } from "./lib/bytes";
import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { ProductRow, Tx } from "./store";

/**
 * Product photos (D-209). What a vendor sends is re-encoded (SECURITY.md, uploads) to two JPEGs in
 * the private bucket, and only those are kept: a large one, whose key is the one the product holds,
 * and a small square one beside it. The key is made here, never taken from the caller.
 */

type M = typeof catalogueQuotesMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Out<K extends keyof M> = z.input<M[K]["output"]>;
type VendorIn = In<"uploadProductImage">["actor"];

const folderOf = (product: { id: string; vendorId: string }) =>
  `vendors/${product.vendorId}/products/${product.id}/`;
/**
 * How many photos a store may add in 24 hours. Cloudflare Images counts every photo against one
 * monthly allowance for the whole platform, so one store must not be able to use it up (D-209).
 */
const PHOTOS_PER_DAY = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

const smallOf = (imageKey: string) => imageKey.replace(/\.jpg$/, ".small.jpg");

/** The product, when it is the vendor's and in the actor's locations; with room for one photo more. */
async function withRoom(
  tx: Tx,
  actor: VendorIn,
  productId: string,
  forUpdate: boolean,
): Promise<ProductRow> {
  const held = await tx.product(productId, forUpdate);
  if (held?.vendorId !== actor.vendorId || !inScope(actor, held.locationId)) {
    throw refuse("NOT_FOUND");
  }
  if (held.imageKeys.length >= PRODUCT_IMAGES_MAX) throw refuse("CONFLICT");
  return held;
}

/**
 * Removes photos' files, once no product names them. A failure is logged, never thrown: the change
 * they belonged to is already made, and a file left in the private bucket is read by nothing.
 */
export async function removePhotos(
  deps: Pick<Deps, "photos" | "logger">,
  product: { id: string; vendorId: string },
  imageKeys: readonly string[],
  correlationId: string,
): Promise<void> {
  // Only files this service made for this product: a key from before D-209 names none.
  const own = imageKeys.filter((k) => k.startsWith(folderOf(product)));
  if (own.length === 0) return;
  try {
    await deps.photos.delete(own.flatMap((k) => [k, smallOf(k)]));
  } catch (error) {
    deps.logger(correlationId).warn("photo_files_left", {
      count: own.length,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Adds a photo to a product. The re-encoding and the bucket come before the transaction that adds
 * the key, so a product never names a file that is not there. The files are removed when the answer
 * is a refusal, or when another send of the same key won; on any other failure they stay, since the
 * transaction may have been committed.
 */
export async function uploadProductImage(
  deps: Deps,
  input: In<"uploadProductImage">,
  correlationId: string,
): Promise<Out<"uploadProductImage">> {
  const { actor, productId, contentBase64, ...rest } = input;
  mayWrite(actor, ["owner", "manager"]);
  const bytes = base64Bytes(contentBase64);
  const product = { id: productId, vendorId: actor.vendorId };
  const imageKey = `${folderOf(product)}${uuidv7(deps.now())}.jpg`;
  const remove = () => removePhotos(deps, product, [imageKey], correlationId);
  let answer: Out<"uploadProductImage">;
  try {
    answer = await keyedWrite(deps, {
      actor: vendorActor(actor),
      method: "uploadProductImage",
      // The photo by its hash: up to 13 MB of text is not put through the request's hash.
      input: {
        ...rest,
        actor,
        productId,
        sha256: hex(await crypto.subtle.digest("SHA-256", bytes)),
      },
      prepare: async () => {
        await deps.store.tx(vendorActor(actor), async (tx) => {
          await withRoom(tx, actor, productId, false);
          const since = new Date(deps.now() - DAY_MS);
          const made = await tx.keyedSince("uploadProductImage", actor.vendorId, since);
          if (made >= PHOTOS_PER_DAY) throw refuse("RATE_LIMITED");
        });
        const copies = await deps.pictures.encode(bytes);
        if (copies === undefined) throw refuse("VALIDATION_FAILED");
        try {
          await deps.photos.put(imageKey, copies.large);
          await deps.photos.put(smallOf(imageKey), copies.small);
        } catch (error) {
          await remove();
          throw error;
        }
      },
      work: async (tx) => {
        const held = await withRoom(tx, actor, productId, true);
        const imageKeys = [...held.imageKeys, imageKey];
        await tx.saveProduct({ ...held, imageKeys, updatedAt: new Date(deps.now()) });
        return { productId, imageKey, imageKeys };
      },
    });
  } catch (error) {
    if (error instanceof AppError) await remove();
    throw error;
  }
  if (answer.imageKey === imageKey) return answer;
  // Another send of this key made the photo. The listing may have changed since (a form saved
  // without the photo takes it off again), so the answer names the photos it has now.
  await remove();
  const held = await deps.store.tx(vendorActor(actor), (tx) => tx.product(productId, false));
  if (held?.vendorId !== actor.vendorId || !inScope(actor, held.locationId)) {
    throw refuse("NOT_FOUND");
  }
  return { ...answer, imageKeys: held.imageKeys };
}

/** The small copies, for the portal's own pages; what the actor cannot see is left out. */
export async function getProductImages(
  deps: Deps,
  input: In<"getProductImages">,
): Promise<Out<"getProductImages">> {
  const { actor, images } = input;
  if (actor.vendorStatus !== "approved") throw refuse("FORBIDDEN");
  const rows = await deps.store.tx(vendorActor(actor), (tx) =>
    tx.products([...new Set(images.map((i) => i.productId))]),
  );
  const seen = new Set(
    images
      .filter(({ productId, imageKey }) =>
        rows.some(
          (p) =>
            p.id === productId &&
            p.vendorId === actor.vendorId &&
            inScope(actor, p.locationId) &&
            p.imageKeys.includes(imageKey) &&
            // Only files made here: before D-209 a listing could hold any text as a key.
            imageKey.startsWith(folderOf(p)),
        ),
      )
      .map((i) => i.imageKey),
  );
  const items = await Promise.all(
    [...seen].map(async (imageKey) => {
      const bytes = await deps.photos.get(smallOf(imageKey));
      if (bytes === undefined) return [];
      return [{ imageKey, contentType: "image/jpeg" as const, contentBase64: base64(bytes) }];
    }),
  );
  return { items: items.flat() };
}
