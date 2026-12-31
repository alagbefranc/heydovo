"use client";

import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading, Text } from "@astryxdesign/core/Text";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  type Location,
  catalogueHref,
  defaultTax,
  importHref,
  path,
  readProducts,
  withLocations,
} from "../lib/catalogue";
import { CATALOGUE_TEXT, closedText } from "../lib/catalogue-i18n";
import { post } from "../lib/client";
import { newOrders } from "../lib/home";
import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { IMPORT_TEXT } from "../lib/import-i18n";
import { ordersHref } from "../lib/orders";
import { GROUPS, type Group, groupOf, portalOf, recallGroup } from "../lib/setup";
import { type StoreSummary, readVendor } from "../lib/vendor";
import { Failed, ListLoading } from "./CataloguePage";
import { CheckStep } from "./ImportCheck";
import { DoneStep, FileStep, MatchStep, PausedStep, SavingStep } from "./ImportSteps";
import { StudioObject } from "./PhotoSlot";
import { PortalShell, accountOf, catalogueItem } from "./PortalShell";
import { Progress } from "./Progress";
import { askRole } from "./useCatalogue";
import { type View, useImport } from "./useImport";
import { useOrders } from "./useOrders";

type StoreView =
  | { kind: "loading" }
  | { kind: "failed" }
  | {
      kind: "ready";
      store: StoreSummary;
      locations: Location[];
      /** The one a manager may add at, when there are several. */
      startAt: string;
      manages: boolean;
    };

/**
 * "Add many at once": a store's own list, from its till or spreadsheet, onto Products or Menu. Three
 * steps (the file, its columns, the check), then it is published. From the check on the list is the
 * service's (D-242). Behind its flag; the owner and managers only, which the service decides.
 */
export function ImportPage({ lang }: { lang: Lang }): ReactNode {
  const t = IMPORT_TEXT[lang];
  const [view, setView] = useState<StoreView>({ kind: "loading" });
  const [remembered, setRemembered] = useState<Group | undefined>(undefined);
  /** On the way to the sign-in: the page may go without asking. */
  const isLeaving = useRef(false);
  const ended = useCallback((): void => {
    isLeaving.current = true;
    window.location.assign(`/${lang}/sign-in?r=ended`);
  }, [lang]);

  useEffect(() => {
    setRemembered(recallGroup(window.localStorage));
    const visit: { isLive: boolean } = { isLive: true };
    void (async () => {
      const answer = await post("/api/vendor-service/getVendor");
      if (!visit.isLive) return;
      if (!answer.ok && answer.status === 401) {
        ended();
        return;
      }
      const store = answer.ok ? readVendor(answer.body) : undefined;
      if (store === undefined || !answer.ok) {
        setView({ kind: "failed" });
        return;
      }
      const locations = withLocations(answer.body);
      const isOpen = store.kind === "product" && importHref(lang, store.status) !== undefined;
      const role = isOpen ? await askRole("product") : "staff";
      if (role === "ended") {
        ended();
        return;
      }
      let startAt = locations[0]?.id ?? "";
      if (role === "manages" && locations.length > 1) {
        // A manager's list holds only their own locations, so its first row's is one of them.
        const first = await post(path("listVendorProducts"), { page: { limit: 1 } });
        startAt =
          (first.ok ? readProducts(first.body)?.items[0]?.locationId : undefined) ?? startAt;
      }
      setView({ kind: "ready", store, locations, startAt, manages: role === "manages" });
    })();
    return () => {
      visit.isLive = false;
    };
  }, [lang, ended]);

  const store = view.kind === "ready" ? view.store : undefined;
  const group = store === undefined ? remembered : (groupOf(store.categories) ?? remembered);
  const portal = portalOf(group);
  const isOn = store?.kind === "product" && importHref(lang, store.status) !== undefined;
  const listAt = catalogueHref(lang, store?.status);
  const ordersAt = ordersHref(lang, {
    status: store?.status,
    menu: portal.menu,
    kind: store?.kind,
  });
  const live = useOrders(ordersAt !== undefined, ended);
  const closed =
    view.kind !== "ready"
      ? undefined
      : !isOn
        ? closedText(lang, store?.status)
        : view.manages
          ? undefined
          : { title: t.staffTitle, body: t.staffBody };

  return (
    <PortalShell
      lang={lang}
      account={store === undefined ? undefined : accountOf(lang, store, live.now)}
      waiting={newOrders(live.orders)}
      menu={portal.menu}
      mainHref={ordersAt}
      catalogue={catalogueItem(lang, store, group)}
      current="catalogue"
    >
      <div className="vp-page vp-orders vp-items-page vp-imp">
        <header className="vp-hello">
          <div>
            <Heading level={1} className="vp-title vp-page__title">
              {t.title}
            </Heading>
            <Text as="p" color="secondary" className="vp-hello__day">
              {t.lead}
            </Text>
          </div>
        </header>
        {view.kind === "loading" ? <ListLoading label={CATALOGUE_TEXT[lang].loading} /> : null}
        {view.kind === "failed" ? (
          <Failed
            t={CATALOGUE_TEXT[lang]}
            onRetry={() => {
              window.location.reload();
            }}
          />
        ) : null}
        {closed === undefined ? null : (
          <EmptyState
            className="vp-state"
            headingLevel={2}
            icon={<StudioObject name="sign" />}
            title={closed.title}
            description={closed.body}
            actions={
              <Button
                className="vp-btn vp-btn--secondary"
                label={listAt === undefined ? MESSAGES[lang].navHome : t.toList}
                variant="secondary"
                size="lg"
                href={listAt ?? `/${lang}`}
              />
            }
          />
        )}
        {view.kind === "ready" && closed === undefined && listAt !== undefined ? (
          <Steps
            lang={lang}
            locations={view.locations}
            startAt={view.startAt}
            category={
              group === undefined ? (view.store.categories[0] ?? "other") : GROUPS[group].category
            }
            tax={defaultTax(group)}
            listAt={listAt}
            isLeaving={isLeaving}
            ended={ended}
          />
        ) : null}
      </div>
    </PortalShell>
  );
}

/** Which of the three steps each screen is part of; saving and what it came to are past them. */
const STEP: Readonly<Partial<Record<View["kind"], number>>> = { file: 1, match: 2, check: 3 };

function Steps({
  lang,
  listAt,
  isLeaving,
  locations,
  ...store
}: {
  lang: Lang;
  locations: readonly Location[];
  startAt: string;
  category: string;
  tax: string;
  listAt: string;
  isLeaving: { current: boolean };
  ended: () => void;
}): ReactNode {
  const t = IMPORT_TEXT[lang];
  const list = useImport(store);
  const { view } = list;
  const title = useRef<HTMLHeadingElement>(null);

  /**
   * Each step starts at its top, with its heading read out; not the page's first. As it is drawn: a
   * moment later it would take the focus from someone already in a field, and what they type with it.
   */
  const shown = useRef<View["kind"] | undefined>(undefined);
  useLayoutEffect(() => {
    const was = shown.current;
    if (view.kind === "opening") return;
    shown.current = view.kind;
    if (was === undefined || was === view.kind) return;
    window.scrollTo(0, 0);
    title.current?.focus({ preventScroll: true });
  }, [view.kind]);

  /** The file's items on their way to the service, or the service's to the store's list. */
  const isMidway = view.kind === "saving" || (view.kind === "match" && view.sent !== undefined);
  useEffect(() => {
    if (!isMidway) return;
    const ask = (event: BeforeUnloadEvent): void => {
      if (!isLeaving.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", ask);
    return () => {
      window.removeEventListener("beforeunload", ask);
    };
  }, [isMidway, isLeaving]);

  const step = STEP[view.kind];
  const props = { lang, title, list };
  return (
    <>
      {step === undefined ? null : (
        <div className="vp-imp__steps">
          <Progress
            done={step}
            total={3}
            label={fill(t.step, { n: String(step) })}
            valueText={fill(t.step, { n: String(step) })}
          />
          <Text as="p" color="secondary" className="vp-imp__step" aria-hidden>
            {fill(t.step, { n: String(step) })}
          </Text>
        </div>
      )}
      {view.kind === "opening" ? <ListLoading label={CATALOGUE_TEXT[lang].loading} /> : null}
      {view.kind === "failed" ? <Failed t={CATALOGUE_TEXT[lang]} onRetry={list.openAgain} /> : null}
      {view.kind === "file" ? <FileStep {...props} view={view} locations={locations} /> : null}
      {view.kind === "match" ? <MatchStep {...props} view={view} locations={locations} /> : null}
      {view.kind === "check" ? <CheckStep {...props} view={view} locations={locations} /> : null}
      {view.kind === "saving" ? <SavingStep {...props} /> : null}
      {view.kind === "paused" ? <PausedStep {...props} view={view} /> : null}
      {view.kind === "done" ? <DoneStep {...props} listAt={listAt} /> : null}
    </>
  );
}
