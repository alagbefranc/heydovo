"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { FileInput } from "@astryxdesign/core/FileInput";
import { InputGroup, InputGroupText } from "@astryxdesign/core/InputGroup";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import {
  type FormError,
  type Location,
  PHOTOS_MAX,
  PHOTO_ACCEPT,
  type Pricing,
  type Product,
  type ProductForm,
  type Service,
  type ServiceForm,
  type State,
  TAXES,
  path,
  priceOf,
  productErrors,
  productForm,
  readProduct,
  readService,
  rowOfProduct,
  rowOfService,
  serviceErrors,
  serviceForm,
} from "../lib/catalogue";
import {
  CATALOGUE_TEXT,
  catalogueErrorText,
  type catalogueWords,
  photoErrorText,
} from "../lib/catalogue-i18n";
import { type PhotoToSend, productSaver, serviceSaver } from "../lib/catalogue-save";
import { post } from "../lib/client";
import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { readyPhoto } from "../lib/pictures";
import { earnsCents, minutesLabel, priceLabel, rateLabel } from "../lib/steps";
import { type Photos, type Row, door } from "./useCatalogue";

/** What the page tells its sheet, and what the sheet tells the page. */
export interface SheetProps {
  lang: Lang;
  words: ReturnType<typeof catalogueWords>;
  isOpen: boolean;
  /** The one to edit; undefined for a new one. */
  id: string | undefined;
  /** A new one typed during set-up: its name and price, as the fields take them. */
  start?: { name: string; price: string } | undefined;
  /** The store's category, which a new one is filed under. */
  category: string;
  onClose: () => void;
  /** Saved, and the sheet can close. */
  onSaved: (row: Row, created: boolean) => void;
  /** Saved as `row`, or perhaps saved, though the sheet stays open: the list is out of date. */
  onTouched: (row?: Row) => void;
  onEnded: () => void;
}

/** What the form answers when the sheet is asked to close. */
interface FormHandle {
  isBusy: () => boolean;
  isChanged: () => boolean;
}

/** What a form gets from the sheet around it: where to answer, and the way to ask for the close. */
interface SheetInside {
  form: RefObject<FormHandle | null>;
  close: () => void;
}

/**
 * The sheet (D-210): on a wide screen beside the list, which stays in view; on a phone the whole
 * screen. Save stays at its foot however long the form is. Closing one that was changed asks first,
 * and one being saved does not close.
 */
function Sheet<T>({
  lang,
  words,
  isOpen,
  id,
  method,
  read,
  onClose,
  onEnded,
  children,
}: Pick<SheetProps, "lang" | "words" | "isOpen" | "id" | "onClose" | "onEnded"> & {
  /** Reads the whole one to edit. */
  method: { path: string; body: (id: string) => object };
  read: (answer: unknown) => T | undefined;
  children: (held: T | undefined, sheet: SheetInside) => ReactNode;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  const form = useRef<FormHandle>(null);
  const [isLeaving, setLeaving] = useState(false);
  const [view, setView] = useState<
    { kind: "loading" } | { kind: "failed" } | { kind: "ready"; held: T | undefined }
  >(id === undefined ? { kind: "ready", held: undefined } : { kind: "loading" });
  const title = id === undefined ? words.fresh : words.edit;

  const load = useCallback(async (): Promise<void> => {
    if (id === undefined) return;
    setView({ kind: "loading" });
    const answer = await post(method.path, method.body(id));
    if (!answer.ok && answer.status === 401) {
      onEnded();
      return;
    }
    const held = answer.ok ? read(answer.body) : undefined;
    setView(held === undefined ? { kind: "failed" } : { kind: "ready", held });
  }, [id, method, read, onEnded]);
  useEffect(() => {
    void load();
  }, [load]);

  const close = (): void => {
    if (form.current?.isBusy() === true) return;
    if (form.current?.isChanged() === true) setLeaving(true);
    else onClose();
  };

  return (
    <Drawer
      className="vp-sheet"
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      side="end"
      width={480}
      experimental={{ isFullWidthOnMobile: true }}
      purpose="form"
      label={title}
    >
      {view.kind === "ready" ? (
        children(view.held, { form, close })
      ) : (
        <Layout
          header={<DrawerHeader title={title} onOpenChange={close} />}
          content={
            <LayoutContent>
              {view.kind === "loading" ? (
                <div role="status">
                  <VisuallyHidden>{t.loading}</VisuallyHidden>
                  <div aria-hidden="true" className="vp-sheet__body">
                    {[0, 1, 2, 3].map((i) => (
                      <Skeleton key={i} className="vp-sk vp-sk--row" index={i} />
                    ))}
                  </div>
                </div>
              ) : (
                <EmptyState
                  className="vp-empty"
                  headingLevel={3}
                  title={t.sheetFailed}
                  description={t.failedBody}
                  actions={
                    <Button
                      className="vp-btn vp-btn--secondary"
                      label={t.tryAgain}
                      variant="secondary"
                      size="lg"
                      onClick={() => {
                        void load();
                      }}
                    />
                  }
                />
              )}
            </LayoutContent>
          }
        />
      )}
      {/* Mounted with the question: two layers opened together would fight over the focus. */}
      {isLeaving ? (
        <AlertDialog
          isOpen
          onOpenChange={(open) => {
            if (!open) setLeaving(false);
          }}
          title={t.leaveTitle}
          description={t.leaveBody}
          actionLabel={t.leave}
          actionVariant="secondary"
          cancelLabel={t.stay}
          onAction={() => {
            setLeaving(false);
            onClose();
          }}
        />
      ) : null}
    </Drawer>
  );
}

/** The form's own frame: the fields scroll, what went wrong and Save stay in view. */
function SheetForm({
  lang,
  title,
  busy,
  isWaiting = false,
  note,
  error,
  onClose,
  onSave,
  children,
}: {
  lang: Lang;
  title: string;
  busy: boolean;
  /** Not ready to save yet: a photo is being prepared (`note` says so). */
  isWaiting?: boolean;
  /** What is going on while it saves. */
  note: string | undefined;
  error: string | undefined;
  onClose: () => void;
  onSave: () => void;
  children: ReactNode;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  return (
    <form
      className="vp-sheet__form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !isWaiting) onSave();
      }}
    >
      <Layout
        header={<DrawerHeader title={title} onOpenChange={onClose} />}
        content={
          <LayoutContent>
            <div className="vp-sheet__body">{children}</div>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            {error === undefined ? null : (
              <Banner className="vp-notice" role="alert" status="error" title={error} />
            )}
            <Text as="p" role="status" color="secondary" className="vp-sheet__note">
              {note ?? ""}
            </Text>
            <div className="vp-dialog__actions">
              <Button
                className="vp-btn vp-btn--secondary"
                label={t.cancel}
                variant="secondary"
                size="lg"
                isDisabled={busy}
                onClick={onClose}
              />
              <Button
                className="vp-btn"
                type="submit"
                label={t.save}
                variant="primary"
                size="lg"
                isLoading={busy}
                isDisabled={isWaiting}
              />
            </div>
          </LayoutFooter>
        }
      />
    </form>
  );
}

/** Field props for an error, or none. */
const status = (lang: Lang, error: FormError | undefined) =>
  error === undefined
    ? {}
    : {
        status: { type: "error" as const, message: CATALOGUE_TEXT[lang][error] },
        statusVariant: "detached" as const,
      };

/** Dollars, with the sign where the language writes it: "$12.50", « 12,50 $ ». */
export function PriceField({
  lang,
  id,
  label,
  hint,
  isOptional = false,
  value,
  error,
  onChange,
}: {
  lang: Lang;
  id: string;
  label: string;
  hint?: string | undefined;
  isOptional?: boolean;
  value: string;
  error: FormError | undefined;
  onChange: (value: string) => void;
}): ReactNode {
  const dollar = <InputGroupText>$</InputGroupText>;
  return (
    <InputGroup
      className="vp-price"
      label={label}
      size="lg"
      isOptional={isOptional}
      {...(hint === undefined ? {} : { description: hint })}
      {...(error === undefined
        ? {}
        : { status: { type: "error" as const, message: CATALOGUE_TEXT[lang][error] } })}
    >
      {lang === "fr" ? null : dollar}
      <TextInput
        id={id}
        label={label}
        value={value}
        onChange={onChange}
        inputMode="decimal"
        size="lg"
        {...(error === undefined ? {} : { status: { type: "error" as const } })}
      />
      {lang === "fr" ? dollar : null}
    </InputGroup>
  );
}

/** What the vendor keeps of the price it charges; the standard rate until there is one. */
function Earns({
  lang,
  kind,
  price,
}: {
  lang: Lang;
  kind: "product" | "service";
  price: string;
}): ReactNode {
  const m = MESSAGES[lang];
  const cents = priceOf(price);
  const rate = rateLabel(lang, kind);
  return (
    <Text as="p" color="secondary" className="vp-earn" aria-live="polite">
      {cents === undefined
        ? fill(m.earnRate, { rate })
        : fill(m.earnLine, { amount: priceLabel(lang, earnsCents(cents, kind)), rate })}
    </Text>
  );
}

/** The errors left once these fields have been typed in again. */
const without = <E extends object>(errors: E, change: object): E =>
  Object.fromEntries(Object.entries(errors).filter(([key]) => !Object.hasOwn(change, key))) as E;

/** Moves to the first field that needs something. */
function focusFirst<F extends object>(errors: F, order: readonly (keyof F & string)[]): void {
  const first = order.find((key) => errors[key] !== undefined);
  if (first === undefined) return;
  const field = document.getElementById(`vp-c-${first}`);
  // A list of choices takes the focus on its first one.
  const target = field?.matches("input, textarea, button")
    ? field
    : field?.querySelector<HTMLElement>("input, button");
  (target ?? field)?.focus();
}

const PRODUCT_READ = {
  path: path("getVendorProduct"),
  body: (productId: string) => ({ productId }),
};
const SERVICE_READ = {
  path: path("getVendorService"),
  body: (serviceId: string) => ({ serviceId }),
};

export function ProductSheet({
  locations,
  startAt,
  tax,
  onTax,
  photos,
  ...props
}: SheetProps & {
  locations: readonly Location[];
  /** The location a new one starts at; undefined, the store's first. */
  startAt: string | undefined;
  /** The tax type a new one starts with. */
  tax: string;
  onTax: (tax: string) => void;
  photos: Photos;
}): ReactNode {
  return (
    <Sheet<Product> {...props} method={PRODUCT_READ} read={readProduct}>
      {(held, sheet) => (
        <ProductFields
          {...props}
          held={held}
          sheet={sheet}
          locations={locations}
          startAt={startAt}
          tax={tax}
          onTax={onTax}
          photos={photos}
        />
      )}
    </Sheet>
  );
}

function ProductFields({
  lang,
  words,
  held,
  sheet,
  start,
  category,
  locations,
  startAt,
  tax,
  onTax,
  photos,
  onSaved,
  onTouched,
  onEnded,
}: Omit<SheetProps, "isOpen" | "id" | "onClose"> & {
  held: Product | undefined;
  sheet: SheetInside;
  locations: readonly Location[];
  startAt: string | undefined;
  tax: string;
  onTax: (tax: string) => void;
  photos: Photos;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  const [first] = useState<ProductForm>(() => ({
    ...productForm(held, { lang, locationId: startAt ?? locations[0]?.id ?? "", tax }),
    ...(held === undefined ? start : undefined),
  }));
  const [saver] = useState(() => productSaver(door, { held, form: first, category }));
  const [form, setForm] = useState(first);
  /** The photos it has that stay, then the picked ones. */
  const [keep, setKeep] = useState<string[]>(held?.imageKeys ?? []);
  const [fresh, setFresh] = useState<PhotoToSend[]>([]);
  const [reading, setReading] = useState(false);
  const [photoError, setPhotoError] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<ReturnType<typeof productErrors>>({});
  const [isMore, setMore] = useState(first.sale !== "" || first.brand !== "");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const isChanged = (): boolean => fresh.length > 0 || saver.isChanged(form, keep);
  useImperativeHandle(sheet.form, () => ({ isBusy: () => busy, isChanged }));

  const { want } = photos;
  /** A new one has an id once it is saved, though a photo may keep the form open. */
  const [productId, setProductId] = useState(held?.productId);
  useEffect(() => {
    if (productId !== undefined) want(keep.map((imageKey) => ({ id: productId, imageKey })));
  }, [productId, keep, want]);

  const set = (change: Partial<ProductForm>): void => {
    setForm((had) => ({ ...had, ...change }));
    setErrors((had) => without(had, change));
  };

  const pick = async (files: File[]): Promise<void> => {
    if (files.length === 0) return;
    setReading(true);
    setPhotoError(undefined);
    const room = PHOTOS_MAX - keep.length - fresh.length;
    let failed = files.length > room ? t.photo_many : undefined;
    // One at a time: a phone's photos are large, and all at once can close the page.
    for (const file of files.slice(0, room)) {
      const url = await readyPhoto(file);
      if (url === undefined) failed = t.photo_unreadable;
      else setFresh((had) => [...had, { id: crypto.randomUUID(), url }]);
    }
    setPhotoError(failed);
    setReading(false);
  };

  const save = async (): Promise<void> => {
    const found = productErrors(form);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      if (found.sale !== undefined || found.brand !== undefined) setMore(true);
      // After the fold has opened.
      requestAnimationFrame(() => {
        focusFirst(found, ["name", "price", "size", "tax", "description", "sale", "brand"]);
      });
      return;
    }
    setBusy(true);
    setError(undefined);
    setPhotoError(undefined);
    const outcome = await saver.save(form, {
      keep,
      photos: fresh,
      onPhoto: (n, total) => {
        setNote(fill(t.photoSending, { n: String(n), total: String(total) }));
      },
    });
    setNote(undefined);
    if (outcome.kind === "ended") {
      onEnded();
      return;
    }
    if (outcome.kind === "saved") {
      onTax(form.tax);
      onSaved(rowOfProduct(outcome.held), outcome.created);
      return;
    }
    setBusy(false);
    if (outcome.kind === "photos") {
      // One that cannot be used would only be refused again.
      const done = [...outcome.sent, ...outcome.unusable];
      setProductId(outcome.held.productId);
      setKeep(outcome.held.imageKeys);
      setFresh((had) => had.filter((photo) => !done.includes(photo.id)));
      setError(fill(t.photosLeft, { reason: photoErrorText(lang, outcome.code) }));
      onTouched(rowOfProduct(outcome.held));
      return;
    }
    setError(
      outcome.unsure
        ? t.err_unsure
        : productId === undefined && outcome.code === "NOT_FOUND"
          ? t.err_location
          : catalogueErrorText(lang, outcome.code),
    );
    if (outcome.unsure) onTouched();
  };

  const shown = [
    ...keep.map((key) => ({
      key,
      url: photos.get(key),
      remove: () => {
        setKeep((had) => had.filter((other) => other !== key));
      },
    })),
    ...fresh.map(({ id, url }) => ({
      key: id,
      url,
      remove: () => {
        setFresh((had) => had.filter((photo) => photo.id !== id));
      },
    })),
  ];

  return (
    <SheetForm
      lang={lang}
      title={held === undefined ? words.fresh : words.edit}
      busy={busy}
      isWaiting={reading}
      note={note ?? (reading ? t.photoReading : undefined)}
      error={error}
      onClose={sheet.close}
      onSave={() => {
        void save();
      }}
    >
      <TextInput
        id="vp-c-name"
        label={words.name}
        value={form.name}
        onChange={(name) => {
          set({ name });
        }}
        size="lg"
        {...status(lang, errors.name)}
      />
      <div className="vp-sheet__row">
        <PriceField
          lang={lang}
          id="vp-c-price"
          label={t.price}
          value={form.price}
          error={errors.price}
          onChange={(price) => {
            set({ price });
          }}
        />
        <TextInput
          id="vp-c-size"
          label={t.size}
          isOptional
          placeholder={t.sizeHint}
          value={form.size}
          onChange={(size) => {
            set({ size });
          }}
          size="lg"
          {...status(lang, errors.size)}
        />
      </div>
      <Earns lang={lang} kind="product" price={form.sale.trim() === "" ? form.price : form.sale} />

      <div className="vp-photos">
        <FileInput
          id="vp-c-photos"
          mode="dropzone"
          label={t.photos}
          isOptional
          description={t.photosHint}
          placeholder={t.addPhotos}
          accept={PHOTO_ACCEPT}
          isMultiple
          value={[]}
          isLoading={reading}
          isDisabled={busy || shown.length >= PHOTOS_MAX}
          containerClassName="vp-drop"
          onChange={(picked) => {
            void pick(Array.isArray(picked) ? picked : picked === null ? [] : [picked]);
          }}
          {...(photoError === undefined
            ? {}
            : { status: { type: "error" as const, message: photoError } })}
        />
        {shown.length === 0 ? null : (
          <ul className="vp-photos__list" aria-label={t.photos}>
            {shown.map(({ key, url, remove }, i) => (
              <li key={key}>
                <Thumbnail
                  className="vp-photos__one"
                  label={fill(t.photoNumber, { n: String(i + 1) })}
                  {...(url === undefined ? {} : { src: url })}
                  isDisabled={busy}
                  showRemoveOn="always"
                  onRemove={remove}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div id="vp-c-tax">
        <RadioList
          label={t.tax}
          value={form.tax}
          onChange={(value) => {
            set({ tax: value });
          }}
          {...(errors.tax === undefined
            ? {}
            : { status: { type: "error" as const, message: t[errors.tax] } })}
        >
          {TAXES.map((value) => (
            <RadioListItem
              key={value}
              value={value}
              label={t[`tax_${value}`]}
              description={t[`tax_${value}_hint`]}
            />
          ))}
        </RadioList>
      </div>

      <TextArea
        id="vp-c-description"
        label={t.description}
        isOptional
        description={t.descriptionHint}
        rows={3}
        value={form.description}
        onChange={(description) => {
          set({ description });
        }}
        size="lg"
        {...status(lang, errors.description)}
      />

      {locations.length < 2 ? null : (
        <Selector
          id="vp-c-locationId"
          label={t.location}
          options={locations.map(({ id, label }) => ({ value: id, label }))}
          value={form.locationId}
          onChange={(locationId) => {
            set({ locationId });
          }}
          size="lg"
        />
      )}

      <Collapsible
        className="vp-sheet__more"
        trigger={t.moreFields}
        isOpen={isMore}
        onOpenChange={setMore}
      >
        <div className="vp-sheet__row">
          <PriceField
            lang={lang}
            id="vp-c-sale"
            label={t.sale}
            isOptional
            value={form.sale}
            error={errors.sale}
            onChange={(sale) => {
              set({ sale });
            }}
          />
          <TextInput
            id="vp-c-brand"
            label={t.brand}
            isOptional
            value={form.brand}
            onChange={(brand) => {
              set({ brand });
            }}
            size="lg"
            {...status(lang, errors.brand)}
          />
        </div>
      </Collapsible>

      <StateField
        lang={lang}
        options={[
          ["in", words.in],
          ["out", t.out],
          ["hidden", t.hidden],
        ]}
        value={form.state}
        onChange={(state) => {
          set({ state });
        }}
      />
    </SheetForm>
  );
}

/** In stock, sold out or hidden (a service: shown or hidden). */
function StateField({
  lang,
  options,
  value,
  onChange,
}: {
  lang: Lang;
  options: readonly (readonly [State, string])[];
  value: State;
  onChange: (state: State) => void;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  return (
    <div className="vp-choice">
      <Text as="span" weight="semibold" className="vp-choice__label" aria-hidden>
        {t.state}
      </Text>
      <SegmentedControl
        label={t.state}
        size="lg"
        layout="fill"
        value={value}
        onChange={(next) => {
          onChange(next as State);
        }}
      >
        {options.map(([state, label]) => (
          <SegmentedControlItem key={state} value={state} label={label} />
        ))}
      </SegmentedControl>
      <Text as="p" color="secondary" aria-live="polite" className="vp-choice__hint">
        {value === "hidden" ? t.hiddenHint : ""}
      </Text>
    </div>
  );
}

/** Shortest jobs offered, in hours. */
const MIN_HOURS = [0.5, 1, 1.5, 2, 3, 4] as const;
const PRICINGS: readonly Pricing[] = ["fixed", "hourly", "quote"];

export function ServiceSheet({
  visits,
  ...props
}: SheetProps & {
  /** The vendor goes to the customer: call-out fees apply. */
  visits: boolean;
}): ReactNode {
  return (
    <Sheet<Service> {...props} method={SERVICE_READ} read={readService}>
      {(held, sheet) => <ServiceFields {...props} held={held} sheet={sheet} visits={visits} />}
    </Sheet>
  );
}

function ServiceFields({
  lang,
  words,
  held,
  sheet,
  start,
  category,
  visits,
  onSaved,
  onTouched,
  onEnded,
}: Omit<SheetProps, "isOpen" | "id" | "onClose"> & {
  held: Service | undefined;
  sheet: SheetInside;
  visits: boolean;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  const [first] = useState<ServiceForm>(() => ({
    ...serviceForm(held, lang),
    ...(held === undefined ? start : undefined),
  }));
  const [saver] = useState(() => serviceSaver(door, { held, form: first, category }));
  const [form, setForm] = useState(first);
  const [errors, setErrors] = useState<ReturnType<typeof serviceErrors>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  useImperativeHandle(sheet.form, () => ({
    isBusy: () => busy,
    isChanged: () => saver.isChanged(form),
  }));

  const set = (change: Partial<ServiceForm>): void => {
    setForm((had) => ({ ...had, ...change }));
    setErrors((had) => without(had, change));
  };

  const save = async (): Promise<void> => {
    const found = serviceErrors(form);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      focusFirst(found, ["name", "price", "callout", "emergency", "description"]);
      return;
    }
    setBusy(true);
    setError(undefined);
    const outcome = await saver.save(form);
    if (outcome.kind === "ended") {
      onEnded();
      return;
    }
    if (outcome.kind === "saved") {
      onSaved(rowOfService(outcome.held), outcome.created);
      return;
    }
    setBusy(false);
    if (outcome.kind !== "refused") return;
    setError(outcome.unsure ? t.err_unsure : catalogueErrorText(lang, outcome.code));
    if (outcome.unsure) onTouched();
  };

  // A length this list does not offer stays as it is until another is chosen.
  const kept = held?.minHours;
  const hours = [
    ...MIN_HOURS,
    ...(kept === undefined || (MIN_HOURS as readonly number[]).includes(kept) ? [] : [kept]),
  ].sort((a, b) => a - b);

  return (
    <SheetForm
      lang={lang}
      title={held === undefined ? words.fresh : words.edit}
      busy={busy}
      note={undefined}
      error={error}
      onClose={sheet.close}
      onSave={() => {
        void save();
      }}
    >
      <TextInput
        id="vp-c-name"
        label={words.name}
        value={form.name}
        onChange={(name) => {
          set({ name });
        }}
        size="lg"
        {...status(lang, errors.name)}
      />
      <div className="vp-choice">
        <Text as="span" weight="semibold" className="vp-choice__label" aria-hidden>
          {t.pricing}
        </Text>
        <SegmentedControl
          label={t.pricing}
          size="lg"
          layout="fill"
          value={form.pricing}
          onChange={(value) => {
            set({ pricing: value as Pricing });
            setErrors((had) => without(had, { price: "" }));
          }}
        >
          {PRICINGS.map((value) => (
            <SegmentedControlItem key={value} value={value} label={t[`pricing_${value}`]} />
          ))}
        </SegmentedControl>
      </div>
      {form.pricing === "quote" ? (
        <Text as="p" color="secondary" className="vp-choice__hint">
          {t.quoteHint}
        </Text>
      ) : (
        <>
          <div className={form.pricing === "hourly" ? "vp-sheet__row" : undefined}>
            <PriceField
              lang={lang}
              id="vp-c-price"
              label={form.pricing === "hourly" ? t.priceHour : t.price}
              value={form.price}
              error={errors.price}
              onChange={(price) => {
                set({ price });
              }}
            />
            {form.pricing === "hourly" ? (
              <Selector
                id="vp-c-minHours"
                label={t.minHours}
                options={[
                  { value: "none", label: t.minHoursNone },
                  ...hours.map((h) => ({ value: String(h), label: minutesLabel(lang, h * 60) })),
                ]}
                value={form.minHours === "" ? "none" : form.minHours}
                onChange={(value) => {
                  set({ minHours: value === "none" ? "" : value });
                }}
                size="lg"
              />
            ) : null}
          </div>
          <Earns lang={lang} kind="service" price={form.price} />
        </>
      )}
      {visits || first.callout !== "" || first.emergency !== "" ? (
        <>
          <PriceField
            lang={lang}
            id="vp-c-callout"
            label={t.callout}
            hint={t.calloutHint}
            isOptional
            value={form.callout}
            error={errors.callout}
            onChange={(callout) => {
              set({ callout });
            }}
          />
          <PriceField
            lang={lang}
            id="vp-c-emergency"
            label={t.emergency}
            hint={t.emergencyHint}
            isOptional
            value={form.emergency}
            error={errors.emergency}
            onChange={(emergency) => {
              set({ emergency });
            }}
          />
        </>
      ) : null}
      <TextArea
        id="vp-c-description"
        label={t.description}
        isOptional
        description={t.descriptionHint}
        rows={3}
        value={form.description}
        onChange={(description) => {
          set({ description });
        }}
        size="lg"
        {...status(lang, errors.description)}
      />
      <StateField
        lang={lang}
        options={[
          ["in", words.in],
          ["hidden", t.hidden],
        ]}
        value={form.state}
        onChange={(state) => {
          set({ state });
        }}
      />
    </SheetForm>
  );
}
