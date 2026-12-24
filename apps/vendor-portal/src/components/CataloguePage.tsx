"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Switch } from "@astryxdesign/core/Switch";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { Toast } from "@astryxdesign/core/Toast";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import {
  type ListTab,
  type Location,
  TABS,
  catalogueHref,
  centsText,
  defaultTax,
  importHref,
  withLocations,
} from "../lib/catalogue";
import {
  CATALOGUE_TEXT,
  type CatalogueText,
  catalogueErrorText,
  catalogueWords,
  closedText,
  servicePrice,
} from "../lib/catalogue-i18n";
import { post } from "../lib/client";
import { earningsHref } from "../lib/earnings";
import { newOrders } from "../lib/home";
import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { IMPORT_TEXT } from "../lib/import-i18n";
import { money, ordersHref } from "../lib/orders";
import { GROUP_OBJECT } from "../lib/photos";
import { GROUPS, type Group, groupOf, portalOf, recallGroup } from "../lib/setup";
import { type Item, dropDraft, loadDraft, priceLabel, saveDraft } from "../lib/steps";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { ProductSheet, ServiceSheet, type SheetProps } from "./CatalogueSheet";
import { StudioObject } from "./PhotoSlot";
import { PortalShell, accountOf, catalogueItem } from "./PortalShell";
import {
  type Catalogue,
  type Change,
  type Photos,
  type Row,
  isProductRow,
  useCatalogue,
  usePhotos,
} from "./useCatalogue";
import { useOrders } from "./useOrders";

type StoreView =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; store: StoreSummary; locations: Location[] };

/** The sheet, kept after it closes so it can slide away; `n` gives each opening its own form. */
interface OpenSheet {
  n: number;
  isOpen: boolean;
  id?: string;
  /** The set-up item it was opened from. */
  from?: Item;
}

/**
 * Products, Menu or Services (D-210): what the store sells, on one list. The owner and managers add
 * and change (the sheet beside it); staff switch items in stock and sold out, which is what changes
 * during a day. The service decides who may do what: the page asks it once and shows that.
 */
export function CataloguePage({ lang }: { lang: Lang }): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  const [storeView, setStoreView] = useState<StoreView>({ kind: "loading" });
  const [remembered, setRemembered] = useState<Group | undefined>(undefined);
  const [drafts, setDrafts] = useState<Item[]>([]);
  const [sheet, setSheet] = useState<OpenSheet | undefined>(undefined);
  const [toast, setToast] = useState<{ n: number; text: string } | undefined>(undefined);
  /** The tax type chosen last: a store's products are mostly of one. */
  const lastTax = useRef<string | undefined>(undefined);

  const ended = useCallback((): void => {
    window.location.assign(`/${lang}/sign-in?r=ended`);
  }, [lang]);
  const say = useCallback((text: string): void => {
    setToast((had) => ({ n: (had?.n ?? 0) + 1, text }));
  }, []);

  useEffect(() => {
    setRemembered(recallGroup(window.localStorage));
    setDrafts(loadDraft(window.localStorage, "catalogue")?.items ?? []);
    void (async () => {
      const answer = await post("/api/vendor-service/getVendor");
      if (!answer.ok && answer.status === 401) {
        ended();
        return;
      }
      const store = answer.ok ? readVendor(answer.body, answer.isOwner) : undefined;
      setStoreView(
        store === undefined || !answer.ok
          ? { kind: "failed" }
          : { kind: "ready", store, locations: withLocations(answer.body) },
      );
    })();
  }, [ended]);

  const store = storeView.kind === "ready" ? storeView.store : undefined;
  const locations = storeView.kind === "ready" ? storeView.locations : [];
  const group = store === undefined ? remembered : (groupOf(store.categories) ?? remembered);
  const portal = portalOf(group);
  const kind = store?.kind ?? portal.kind;
  const words = catalogueWords(lang, kind, portal.niche);
  const isOn = catalogueHref(lang, store?.status) !== undefined;
  const ordersAt = ordersHref(lang, {
    status: store?.status,
    menu: portal.menu,
    kind: store?.kind,
  });
  const live = useOrders(ordersAt !== undefined, ended);
  const list = useCatalogue(lang, isOn ? kind : undefined, ended);
  const photos = usePhotos(ended);
  const { want } = photos;
  useEffect(() => {
    want(list.rows.filter(isProductRow));
  }, [list.rows, want]);

  const manages = list.manages === true;
  const openSheet = useCallback((what: Pick<OpenSheet, "id" | "from"> = {}): void => {
    setSheet((had) => ({ n: (had?.n ?? 0) + 1, isOpen: true, ...what }));
  }, []);
  const closeSheet = (): void => {
    setSheet((had) => (had === undefined ? undefined : { ...had, isOpen: false }));
  };

  // Home's "Add a product" comes here with #add: the form opens once, not again on a reload.
  useEffect(() => {
    if (!manages || window.location.hash !== "#add") return;
    window.history.replaceState(null, "", window.location.pathname);
    openSheet();
  }, [manages, openSheet]);

  const keepDrafts = (items: Item[]): void => {
    setDrafts(items);
    if (items.length === 0) dropDraft(window.localStorage, "catalogue");
    else saveDraft(window.localStorage, "catalogue", { items });
  };

  const told = (change: Change, done: string): void => {
    say(
      change.kind === "done"
        ? done
        : change.kind === "unsure"
          ? change.isRead
            ? t.switchUnsure
            : t.switchUnread
          : catalogueErrorText(lang, change.code),
    );
  };

  /** The set-up item the sheet was opened from is on the store's list now. */
  const listed = (): void => {
    if (sheet?.from !== undefined) keepDrafts(drafts.filter((item) => item !== sheet.from));
  };

  const sheetProps: SheetProps | undefined =
    sheet === undefined
      ? undefined
      : {
          lang,
          words,
          isOpen: sheet.isOpen,
          id: sheet.id,
          start:
            sheet.from === undefined
              ? undefined
              : { name: sheet.from.name, price: centsText(sheet.from.priceCents, lang) },
          category:
            group === undefined ? (store?.categories[0] ?? "other") : GROUPS[group].category,
          onClose: closeSheet,
          onSaved: (row, created) => {
            closeSheet();
            say(fill(created ? t.added : t.saved, { name: row.name }));
            listed();
            // A new one is on top of the whole list, whatever tab was showing.
            if (created && list.tab !== "all") list.setTab("all");
            else list.settle(row);
          },
          onTouched: (row) => {
            if (row === undefined) {
              void list.reload();
              return;
            }
            list.settle(row);
            listed();
          },
          onEnded: ended,
        };

  const isLoading = storeView.kind === "loading" || (isOn && list.manages === undefined);
  const isBare = list.view === "ready" && list.tab === "all" && list.rows.length === 0;
  const closed = closedText(lang, store?.status);
  const manyAt = kind === "product" ? importHref(lang, store?.status) : undefined;

  return (
    <PortalShell
      lang={lang}
      account={store === undefined ? undefined : accountOf(lang, store, live.now)}
      waiting={newOrders(live.orders)}
      menu={portal.menu}
      mainHref={ordersAt}
      catalogue={catalogueItem(lang, store, group)}
      earnings={earningsHref(lang, store)}
      current="catalogue"
    >
      <div className="vp-page vp-orders vp-items-page">
        <header className="vp-hello">
          <div>
            <Heading level={1} className="vp-title vp-page__title">
              {words.title}
            </Heading>
            <Text as="p" color="secondary" className="vp-hello__day">
              {words.lead}
            </Text>
          </div>
          {manages ? (
            <div className="vp-hello__do">
              {manyAt === undefined ? null : (
                <Button
                  className="vp-btn vp-btn--secondary"
                  label={IMPORT_TEXT[lang].title}
                  variant="secondary"
                  size="lg"
                  href={manyAt}
                />
              )}
              <Button
                className="vp-btn"
                label={words.add}
                variant="primary"
                size="lg"
                onClick={() => {
                  openSheet();
                }}
              />
            </div>
          ) : null}
        </header>

        {isLoading ? <ListLoading label={t.loading} /> : null}
        {storeView.kind === "failed" ? (
          <Failed
            t={t}
            onRetry={() => {
              window.location.reload();
            }}
          />
        ) : null}
        {store !== undefined && !isOn ? (
          <EmptyState
            className="vp-state"
            headingLevel={2}
            icon={<StudioObject name="sign" />}
            title={closed.title}
            description={closed.body}
            actions={
              <Button
                className="vp-btn vp-btn--secondary"
                label={MESSAGES[lang].navHome}
                variant="secondary"
                size="lg"
                href={`/${lang}`}
              />
            }
          />
        ) : null}

        {isOn && !isLoading ? (
          <>
            {manages ? null : (
              <Banner
                className="vp-notice"
                role="status"
                status="info"
                title={kind === "product" ? t.staffNote : t.staffNoteService}
              />
            )}
            {manages && drafts.length > 0 ? (
              <Drafts
                lang={lang}
                items={drafts}
                onAdd={(from) => {
                  openSheet({ from });
                }}
                onDrop={(item) => {
                  keepDrafts(drafts.filter((other) => other !== item));
                }}
              />
            ) : null}
            <section className="vp-orders__list" aria-label={t.listLabel}>
              {isBare ? null : (
                <TabList
                  className="vp-orders__tabs"
                  aria-label={t.tabsLabel}
                  role="tablist"
                  value={list.tab}
                  onChange={(value) => {
                    list.setTab(value as ListTab);
                  }}
                  layout="hug"
                  overflow="auto"
                  size="md"
                >
                  {TABS[kind].map((k) => (
                    <Tab
                      key={k}
                      value={k}
                      label={k === "all" ? t.tab_all : k === "in" ? words.in : t[k]}
                      panelId="vp-items-panel"
                    />
                  ))}
                </TabList>
              )}
              <div
                id="vp-items-panel"
                {...(isBare ? {} : { role: "tabpanel", "aria-label": words.title })}
              >
                {list.view === "loading" ? (
                  <ListLoading label={t.loading} />
                ) : list.view === "failed" ? (
                  <Failed
                    t={t}
                    onRetry={() => {
                      void list.reload();
                    }}
                  />
                ) : list.rows.length === 0 ? (
                  <EmptyState
                    className="vp-empty"
                    headingLevel={2}
                    icon={<StudioObject name={GROUP_OBJECT[group ?? "grocer"]} />}
                    title={list.tab === "all" ? words.empty : t[`empty_${list.tab}`]}
                    description={
                      list.tab !== "all"
                        ? t[`empty_${list.tab}_body`]
                        : manages
                          ? t.empty_all_body
                          : t.empty_staff_body
                    }
                  />
                ) : (
                  <ItemTable
                    lang={lang}
                    list={list}
                    inWord={words.in}
                    locations={locations}
                    photos={photos}
                    onOpen={
                      manages
                        ? (id) => {
                            openSheet({ id });
                          }
                        : undefined
                    }
                    onStock={(row, inStock) => {
                      void list.setStock(row, inStock).then((change) => {
                        told(change, fill(inStock ? t.nowIn : t.nowOut, { name: row.name }));
                      });
                    }}
                    onShow={(row, shown) => {
                      void list.setState(row, shown).then((change) => {
                        told(change, fill(shown ? t.nowShown : t.nowHidden, { name: row.name }));
                      });
                    }}
                  />
                )}
                {list.view === "ready" && list.hasMore ? (
                  <div className="vp-items-page__more">
                    <Button
                      className="vp-btn vp-btn--secondary"
                      label={t.more}
                      variant="secondary"
                      size="lg"
                      isLoading={list.isReadingMore}
                      onClick={() => {
                        void list.showMore().then((done) => {
                          if (!done) say(t.moreFailed);
                        });
                      }}
                    />
                  </div>
                ) : null}
              </div>
            </section>
          </>
        ) : null}
      </div>

      {sheetProps === undefined ? null : kind === "product" ? (
        <ProductSheet
          key={sheet?.n}
          {...sheetProps}
          locations={locations}
          // A manager's list holds only their own locations, so its first row's is one of them.
          startAt={list.rows.find(isProductRow)?.locationId}
          tax={lastTax.current ?? defaultTax(group)}
          onTax={(tax) => {
            lastTax.current = tax;
          }}
          photos={photos}
        />
      ) : (
        <ServiceSheet key={sheet?.n} {...sheetProps} visits={portal.visits} />
      )}

      {toast === undefined ? null : (
        <div className="vp-toast vp-toast--over-bar">
          {/* Its own number: the timer of one still showing never hides the next. */}
          <Toast
            key={toast.n}
            type="info"
            body={toast.text}
            isAutoHide
            autoHideDuration={6000}
            onDismiss={() => {
              setToast(undefined);
            }}
          />
        </div>
      )}
    </PortalShell>
  );
}

export function Failed({ t, onRetry }: { t: CatalogueText; onRetry: () => void }): ReactNode {
  return (
    <EmptyState
      className="vp-state"
      headingLevel={2}
      icon={<StudioObject name="clock" />}
      title={t.failedTitle}
      description={t.failedBody}
      actions={
        <Button
          className="vp-btn vp-btn--secondary"
          label={t.tryAgain}
          variant="secondary"
          size="lg"
          onClick={onRetry}
        />
      }
    />
  );
}

/** What was typed during set-up and is only on this device: each one opens the form, filled in. */
function Drafts({
  lang,
  items,
  onAdd,
  onDrop,
}: {
  lang: Lang;
  items: readonly Item[];
  onAdd: (item: Item) => void;
  onDrop: (item: Item) => void;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  return (
    <Card className="vp-card" role="region" aria-labelledby="vp-drafts-title">
      <Heading level={2} id="vp-drafts-title" className="vp-card__title">
        {t.draftTitle}
      </Heading>
      <Text as="p" color="secondary" className="vp-card__body">
        {t.draftBody}
      </Text>
      <List className="vp-rows" edge="flush" aria-labelledby="vp-drafts-title">
        {items.map((item, i) => (
          <ListItem
            key={`${item.name}-${String(i)}`}
            className="vp-draft"
            label={item.name}
            description={priceLabel(lang, item.priceCents)}
            endContent={
              <span className="vp-draft__end">
                <Button
                  className="vp-btn vp-btn--secondary"
                  label={fill(t.draftAddName, { name: item.name })}
                  variant="secondary"
                  onClick={() => {
                    onAdd(item);
                  }}
                >
                  {t.draftAdd}
                </Button>
                <IconButton
                  label={fill(MESSAGES[lang].removeItem, { name: item.name })}
                  variant="ghost"
                  icon={<Icon icon="close" aria-hidden />}
                  onClick={() => {
                    onDrop(item);
                  }}
                />
              </span>
            }
          />
        ))}
      </List>
    </Card>
  );
}

/**
 * The list (Shopify's product table; on a phone Klarna's rows): the photo, the name and what it
 * costs, then what changes in a day, the stock switch. The name opens it (keyboard and screen
 * reader), and so does a click anywhere else on the row.
 */
function ItemTable({
  lang,
  list,
  inWord,
  locations,
  photos,
  onOpen,
  onStock,
  onShow,
}: {
  lang: Lang;
  list: Catalogue;
  /** "In stock", "Available" or "Shown". */
  inWord: string;
  locations: readonly Location[];
  photos: Photos;
  /** Undefined for staff: nothing to open. */
  onOpen: ((id: string) => void) | undefined;
  onStock: (row: Extract<Row, { inStock: boolean }>, inStock: boolean) => void;
  onShow: (row: Row, shown: boolean) => void;
}): ReactNode {
  const t = CATALOGUE_TEXT[lang];
  const hasPlaces = locations.length > 1 && list.rows.some(isProductRow);
  return (
    <Table className="vp-table" density="balanced" dividers="rows" hasHover={onOpen !== undefined}>
      <TableHeader>
        <TableRow isHeaderRow>
          <TableHeaderCell scope="col">{t.colName}</TableHeaderCell>
          <TableHeaderCell scope="col" className="vp-col--wide">
            {t.colPrice}
          </TableHeaderCell>
          {hasPlaces ? (
            <TableHeaderCell scope="col" className="vp-col--wide">
              {t.colLocation}
            </TableHeaderCell>
          ) : null}
          <TableHeaderCell scope="col">{t.colState}</TableHeaderCell>
          {onOpen === undefined ? null : (
            <TableHeaderCell scope="col" className="vp-col--wide vp-col--end">
              <VisuallyHidden>{t.colMore}</VisuallyHidden>
            </TableHeaderCell>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {list.rows.map((row) => {
          const isBusy = list.busy.has(row.id);
          const product = isProductRow(row) ? row : undefined;
          const price =
            product === undefined ? (
              servicePrice(lang, row as Exclude<Row, { inStock: boolean }>)
            ) : (
              <ProductPrice lang={lang} row={product} />
            );
          const photo = photos.get(product?.imageKey);
          const place = locations.find(({ id }) => id === product?.locationId)?.label;
          return (
            <TableRow
              key={row.id}
              className={onOpen === undefined ? "vp-item" : "vp-item vp-row"}
              onClick={() => {
                onOpen?.(row.id);
              }}
            >
              <TableCell>
                <span className="vp-item__what">
                  {product === undefined ? null : (
                    <span aria-hidden="true" className="vp-item__pic">
                      <Thumbnail
                        label={row.name}
                        {...(photo === undefined ? {} : { src: photo })}
                      />
                    </span>
                  )}
                  <span className="vp-item__text">
                    {onOpen === undefined ? (
                      <span className="vp-item__name">{row.name}</span>
                    ) : (
                      <button
                        type="button"
                        className="vp-row__open vp-item__name"
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(row.id);
                        }}
                      >
                        {row.name}
                      </button>
                    )}
                    {product?.sizeLabel === undefined ? null : (
                      <span className="vp-item__meta">{product.sizeLabel}</span>
                    )}
                    <span className="vp-row__phone">{price}</span>
                  </span>
                </span>
              </TableCell>
              <TableCell className="vp-col--wide">{price}</TableCell>
              {hasPlaces ? <TableCell className="vp-col--wide">{place ?? ""}</TableCell> : null}
              <TableCell
                className="vp-item__state"
                onClick={(event) => {
                  // The switch's own cell: a near miss does not open the item.
                  event.stopPropagation();
                }}
              >
                {!row.active ? (
                  <Badge className="vp-badge" label={t.hidden} />
                ) : product === undefined ? (
                  <Badge className="vp-badge" label={inWord} />
                ) : (
                  <span className="vp-item__switch">
                    <Switch
                      label={fill(t.stockSwitch, { name: product.name })}
                      isLabelHidden
                      value={product.inStock}
                      isLoading={isBusy}
                      onChange={(inStock) => {
                        if (!isBusy) onStock(product, inStock);
                      }}
                    />
                    <span aria-hidden="true">{product.inStock ? inWord : t.out}</span>
                  </span>
                )}
              </TableCell>
              {onOpen === undefined ? null : (
                // On a phone the row opens the sheet, which has both: the name gets the room.
                <TableCell
                  className="vp-col--wide vp-col--end"
                  onClick={(event) => {
                    event.stopPropagation();
                  }}
                >
                  <MoreMenu
                    label={fill(t.moreFor, { name: row.name })}
                    isDisabled={isBusy}
                    items={[
                      {
                        label: t.edit,
                        onClick: () => {
                          onOpen(row.id);
                        },
                      },
                      {
                        label: row.active ? t.hide : t.show,
                        onClick: () => {
                          onShow(row, !row.active);
                        },
                      },
                    ]}
                  />
                </TableCell>
              )}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function ProductPrice({
  lang,
  row,
}: {
  lang: Lang;
  row: Extract<Row, { inStock: boolean }>;
}): ReactNode {
  if (row.salePriceCents === undefined)
    return <span className="vp-money">{money(row.priceCents, lang)}</span>;
  return (
    <span className="vp-item__sale">
      <VisuallyHidden>{CATALOGUE_TEXT[lang].sale}</VisuallyHidden>
      <span className="vp-money">{money(row.salePriceCents, lang)}</span>
      <VisuallyHidden>{CATALOGUE_TEXT[lang].price}</VisuallyHidden>
      <s>{money(row.priceCents, lang)}</s>
    </span>
  );
}

/** Loading: the rows' shape in grey, drawn once mounted (Skeleton sizes are inline styles). */
export function ListLoading({ label }: { label: string }): ReactNode {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return (
    <div className="vp-loading vp-items-page__loading" role="status">
      <VisuallyHidden>{label}</VisuallyHidden>
      {mounted ? (
        <div aria-hidden="true" className="vp-orders__skeleton">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="vp-sk vp-sk--row" index={i} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
