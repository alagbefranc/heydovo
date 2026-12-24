/**
 * Saving one product or service (D-210): the listing first, then its photos one by one, since a
 * photo needs the product it belongs to. One saver lives as long as its form is open and remembers
 * what a lost answer may have left behind, so trying again never adds a second product. Pure but for
 * the `post` it is given (test/catalogue-save.test.ts).
 */
import {
  type Product,
  type ProductForm,
  type Service,
  type ServiceForm,
  isSame,
  path,
  productBody,
  readProduct,
  readService,
  readUpload,
  serviceBody,
  shownState,
  uploadBody,
} from "./catalogue";
import type { Answer } from "./client";

export interface Door {
  post: (path: string, body: unknown) => Promise<Answer>;
  newKey: () => string;
}

/** A picked photo: a JPEG `data:` URL, and the id that is its upload's idempotency key. */
export interface PhotoToSend {
  id: string;
  url: string;
}

export type Outcome<T> =
  | { kind: "saved"; held: T; created: boolean }
  /** The session is over: nothing more can be sent. */
  | { kind: "ended" }
  /** `unsure`: the answer was lost, so it may have been saved. */
  | { kind: "refused"; code: string; unsure: boolean }
  /** The listing is saved; of the photos some went (`sent`) and some never will (`unusable`). */
  | { kind: "photos"; held: T; code: string; sent: string[]; unusable: string[] };

type Raw = Record<string, unknown>;
type Refusal = Extract<Answer, { ok: false }>;
type Stop = { kind: "ended" } | { kind: "refused"; code: string; unsure: boolean };

const isUnsure = (answer: Refusal): boolean => answer.status === 0 || answer.status >= 500;
const stopped = (answer: Refusal): Stop =>
  answer.status === 401
    ? { kind: "ended" }
    : { kind: "refused", code: answer.code, unsure: isUnsure(answer) };

/**
 * The service's answers about what was sent: it looked at the request and did nothing. Any other
 * refusal (too many tries, a session that changed) came before it looked, and says nothing about a
 * first request whose answer was lost.
 */
const LOOKED_AT = new Set(["VALIDATION_FAILED", "RESTRICTED_ITEM", "NOT_FOUND", "NOT_ELIGIBLE"]);

/** Sends the listing and keeps what is held now. */
function listingSaver<T, F extends object>(
  door: Door,
  shape: {
    method: "upsertProduct" | "upsertService";
    id: "productId" | "serviceId";
    held: T | undefined;
    form: F;
    body: (form: F, held: T | undefined) => Raw;
    /** The body as saved, read back as what the store now holds. */
    read: (saved: Raw, before: T | undefined) => T | undefined;
    /** What an edit is written over: the listing as the store holds it at that moment. */
    refresh?: (form: F, base: F, held: T) => Promise<{ form: F; held: T } | Stop>;
  },
) {
  const created = shape.held === undefined;
  let held = shape.held;
  let base = shape.form;
  /** A request whose answer never came, kept as it was sent. */
  let lost: { text: string; key: string } | undefined;

  const isLost = (): boolean => lost !== undefined;

  const send = async (body: Raw): Promise<Stop | undefined> => {
    const text = JSON.stringify(body);
    const key = lost?.text === text ? lost.key : door.newKey();
    const answer = await door.post(path(shape.method), { ...body, idempotencyKey: key });
    const id = answer.ok ? (answer.body as Raw | null)?.[shape.id] : undefined;
    const now = typeof id === "string" ? shape.read({ ...body, [shape.id]: id }, held) : undefined;
    if (now !== undefined) {
      held = now;
      lost = undefined;
      return undefined;
    }
    // An answer it cannot read says nothing about what was saved: the same as none.
    const refusal: Refusal = answer.ok ? { ok: false, status: 0, code: "UNAVAILABLE" } : answer;
    if (isUnsure(refusal)) lost = { text, key };
    else if (LOOKED_AT.has(refusal.code)) lost = undefined;
    return stopped(refusal);
  };

  return {
    created,
    held: () => held,
    setHeld: (next: T) => {
      held = next;
    },
    isChanged: (form: F) => !isSame(form, base),
    save: async (
      form: F,
      must: boolean,
      extra: (held: T | undefined) => Raw = () => ({}),
    ): Promise<Stop | undefined> => {
      if (held !== undefined && !must && isSame(form, base)) return undefined;
      if (
        held === undefined &&
        lost !== undefined &&
        lost.text !== JSON.stringify({ ...shape.body(form, held), ...extra(held) })
      ) {
        // The first request may have landed: the very same one again says which product it made, and
        // what changed since is then an edit of it. Looked at and refused, it never landed: the new
        // one is sent.
        const again = await send(JSON.parse(lost.text) as Raw);
        if (again !== undefined && isLost()) return again;
      }
      let sending = form;
      if (held !== undefined && shape.refresh !== undefined) {
        const now = await shape.refresh(form, base, held);
        if ("kind" in now) return now;
        ({ form: sending, held } = now);
      }
      const stop = await send({ ...shape.body(sending, held), ...extra(held) });
      if (stop === undefined) base = form;
      return stop;
    },
  };
}

export interface ProductSaver {
  isChanged: (form: ProductForm, keep: readonly string[]) => boolean;
  save: (
    form: ProductForm,
    options: {
      /** The photos it had that stay; left out, all of them. */
      keep?: readonly string[];
      photos?: readonly PhotoToSend[];
      onPhoto?: (n: number, total: number) => void;
    },
  ) => Promise<Outcome<Product>>;
}

export function productSaver(
  door: Door,
  start: { held: Product | undefined; form: ProductForm; category: string },
): ProductSaver {
  const listing = listingSaver<Product, ProductForm>(door, {
    method: "upsertProduct",
    id: "productId",
    held: start.held,
    form: start.form,
    body: (form, held) => {
      const { idempotencyKey: _key, ...body } = productBody(form, held, {
        category: start.category,
        key: "",
      });
      return body;
    },
    read: (saved, before) => readProduct({ imageKeys: before?.imageKeys ?? [], ...saved }),
    // Stock changes during the day, by staff or by text, while this form is open for something
    // else: unless it was changed here, what goes back is how it stands now, never how it stood.
    refresh: async (form, base, { productId }) => {
      const answer = await door.post(path("getVendorProduct"), { productId });
      if (!answer.ok && answer.status === 401) return { kind: "ended" };
      const held = answer.ok ? readProduct(answer.body) : undefined;
      // Nothing was sent yet, so nothing can be unsure.
      if (held === undefined)
        return { kind: "refused", code: answer.ok ? "UNAVAILABLE" : answer.code, unsure: false };
      return {
        held,
        form: form.state === base.state ? { ...form, state: shownState(held) } : form,
      };
    },
  });
  /** The photos taken off. */
  const gone = (keep: readonly string[]): string[] =>
    (listing.held()?.imageKeys ?? []).filter((key) => !keep.includes(key));

  return {
    isChanged: (form, keep) => listing.isChanged(form) || gone(keep).length > 0,
    save: async (form, { keep, photos = [], onPhoto }) => {
      const off = keep === undefined ? [] : gone(keep);
      const stop = await listing.save(form, off.length > 0, (now) =>
        off.length === 0 || now === undefined
          ? {}
          : { imageKeys: now.imageKeys.filter((key) => !off.includes(key)) },
      );
      if (stop !== undefined) return stop;
      const held = listing.held();
      if (held === undefined) return { kind: "refused", code: "UNAVAILABLE", unsure: true };

      let now = held;
      let code: string | undefined;
      const sent: string[] = [];
      const unusable: string[] = [];
      for (const [i, photo] of photos.entries()) {
        onPhoto?.(i + 1, photos.length);
        const base64 = photo.url.slice(photo.url.indexOf(",") + 1);
        const answer = await door.post(
          path("uploadProductImage"),
          uploadBody(held.productId, base64, photo.id),
        );
        if (answer.ok) {
          sent.push(photo.id);
          now = { ...now, imageKeys: readUpload(answer.body) ?? now.imageKeys };
          listing.setHeld(now);
          continue;
        }
        if (answer.status === 401) return { kind: "ended" };
        code ??= answer.code;
        // One picture the service cannot read says nothing about the next; anything else does.
        if (answer.code !== "VALIDATION_FAILED") break;
        unusable.push(photo.id);
      }
      return code === undefined
        ? { kind: "saved", held: now, created: listing.created }
        : { kind: "photos", held: now, code, sent, unusable };
    },
  };
}

export interface ServiceSaver {
  isChanged: (form: ServiceForm) => boolean;
  save: (form: ServiceForm) => Promise<Outcome<Service>>;
}

export function serviceSaver(
  door: Door,
  start: { held: Service | undefined; form: ServiceForm; category: string },
): ServiceSaver {
  const listing = listingSaver<Service, ServiceForm>(door, {
    method: "upsertService",
    id: "serviceId",
    held: start.held,
    form: start.form,
    body: (form, held) => {
      const { idempotencyKey: _key, ...body } = serviceBody(form, held, {
        category: start.category,
        key: "",
      });
      return body;
    },
    read: (saved) => readService(saved),
  });
  return {
    isChanged: (form) => listing.isChanged(form),
    save: async (form) => {
      const stop = await listing.save(form, false);
      if (stop !== undefined) return stop;
      const held = listing.held();
      if (held === undefined) return { kind: "refused", code: "UNAVAILABLE", unsure: true };
      return { kind: "saved", held, created: listing.created };
    },
  };
}
