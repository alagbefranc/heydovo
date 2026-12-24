"use client";

import { Button } from "@astryxdesign/core/Button";
import { FieldStatus } from "@astryxdesign/core/FieldStatus";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { InputGroup, InputGroupText } from "@astryxdesign/core/InputGroup";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { type Lang, MESSAGES, fill } from "../lib/i18n";
import { groupPhoto } from "../lib/photos";
import { type Group, portalOf } from "../lib/setup";
import {
  type Item,
  SERVICE_MINUTES,
  type StepErrors,
  dropDraft,
  earnsCents,
  itemErrors,
  loadDraft,
  minutesLabel,
  parsePrice,
  priceLabel,
  rateLabel,
  saveDraft,
  wizardProgress,
} from "../lib/steps";
import { useGroup } from "./useGroup";
import { DoneScreen, LoadFailed, NextButton, WizardFrame } from "./WizardFrame";

/**
 * Get started, step 3: the catalogue (D-189, D-207): one short form (the name, the price in dollars, and for services how long it
 * takes) with an Add pill, then the list added so far (name, price · length, remove). The words
 * come from the niche's row: products, a menu or services. No catalogue route takes an applicant's
 * items yet (docs/PENDING.md), so Next keeps the list on this device.
 */
export function CatalogueWizard({ lang }: { lang: Lang }): ReactNode {
  const { ready, failed, group } = useGroup(lang);
  if (failed) return <LoadFailed lang={lang} />;
  if (!ready) return <div className="vp-wiz" />;
  return <Catalogue lang={lang} group={group} />;
}

function Catalogue({ lang, group }: { lang: Lang; group: Group | undefined }): ReactNode {
  const t = MESSAGES[lang];
  const portal = portalOf(group);
  const [items, setItems] = useState<Item[]>([]);
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [errors, setErrors] = useState<StepErrors>({});
  const [saved, setSaved] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const kept = loadDraft(window.localStorage, "catalogue");
    if (kept !== undefined) setItems(kept.items);
  }, []);

  const typed = (): Item => ({
    name: name.trim(),
    priceCents: parsePrice(price) ?? 0,
    ...(portal.duration ? { minutes } : {}),
  });

  const add = (): void => {
    const found = itemErrors(name, price);
    setErrors(found);
    const first = Object.keys(found)[0];
    if (first !== undefined) {
      document.getElementById(`vp-f-${first}`)?.focus();
      return;
    }
    const item = typed();
    setItems((list) => [...list, item]);
    setName("");
    setPrice("");
    document.getElementById("vp-f-name")?.focus();
  };

  const submit = (): void => {
    // Enter in a half-typed item adds it, as the Add pill does; Next moves on only from a list.
    if (name.trim() !== "" || price.trim() !== "") {
      add();
      return;
    }
    if (items.length === 0) {
      setErrors({ items: "errNoItems" });
      document.getElementById("vp-f-name")?.focus();
      return;
    }
    saveDraft(window.localStorage, "catalogue", { items });
    setSaved(true);
  };

  if (saved)
    return (
      <DoneScreen
        lang={lang}
        group={group}
        title={t.savedTitle}
        body={t.saved_catalogue_body}
        toast={t.savedToast}
        next={{ label: t.cta_payouts, href: `/${lang}/setup/payouts` }}
      />
    );

  const status = (key: "name" | "price") => {
    const message = errors[key];
    return message === undefined
      ? {}
      : {
          status: { type: "error" as const, message: t[message] },
          statusVariant: "detached" as const,
        };
  };
  const cents = parsePrice(price);
  const rate = rateLabel(lang, portal.kind);
  // The unit where the language writes it: "$12.50", « 12,50 $ ».
  const dollar = <InputGroupText>$</InputGroupText>;

  return (
    <WizardFrame
      lang={lang}
      title={t[portal.copy.catalogue.cta]}
      titleRef={title}
      progress={wizardProgress(group, "catalogue", 0)}
      photo={groupPhoto(group)}
      save={() => {
        // A finished item still in the form counts; a half-typed one does not.
        const whole = Object.keys(itemErrors(name, price)).length === 0;
        const list = whole ? [...items, typed()] : items;
        if (list.length > 0) saveDraft(window.localStorage, "catalogue", { items: list });
        else dropDraft(window.localStorage, "catalogue");
      }}
      back={{ href: `/${lang}` }}
      primary={<NextButton lang={lang} />}
      onSubmit={submit}
    >
      <TextInput
        id="vp-f-name"
        label={t[portal.itemName]}
        value={name}
        onChange={(value) => {
          setName(value);
          setErrors({});
        }}
        size="lg"
        {...status("name")}
      />
      <div className="vp-wiz__row vp-item-row">
        <InputGroup
          className="vp-price"
          label={t.priceLabel}
          size="lg"
          {...(errors.price === undefined
            ? {}
            : { status: { type: "error" as const, message: t[errors.price] } })}
        >
          {lang === "fr" ? null : dollar}
          <TextInput
            id="vp-f-price"
            label={t.priceLabel}
            value={price}
            onChange={(value) => {
              setPrice(value);
              setErrors({});
            }}
            inputMode="decimal"
            size="lg"
            {...(errors.price === undefined ? {} : { status: { type: "error" as const } })}
          />
          {lang === "fr" ? dollar : null}
        </InputGroup>
        {portal.duration ? (
          <Selector
            id="vp-f-minutes"
            label={t.durationLabel}
            options={SERVICE_MINUTES.map((m) => ({
              value: String(m),
              label: minutesLabel(lang, m),
            }))}
            value={String(minutes)}
            onChange={(value) => {
              setMinutes(Number(value));
            }}
            size="lg"
          />
        ) : null}
      </div>
      {/* What the vendor keeps, as soon as there is a price; the standard rate until then. */}
      <Text as="p" color="secondary" className="vp-earn" aria-live="polite">
        {cents === undefined
          ? fill(t.earnRate, { rate })
          : fill(t.earnLine, { amount: priceLabel(lang, earnsCents(cents, portal.kind)), rate })}
      </Text>
      <Button
        className="vp-btn vp-btn--secondary vp-add"
        label={t.add}
        variant="secondary"
        size="lg"
        onClick={add}
      />
      {errors.items === undefined ? null : (
        <FieldStatus type="error" variant="detached" message={t[errors.items]} />
      )}
      {items.length === 0 ? null : (
        <section className="vp-items" aria-labelledby="vp-items-title">
          <Text as="h2" id="vp-items-title" weight="semibold" className="vp-items__title">
            {t.addedTitle}
          </Text>
          <List className="vp-items__list" aria-labelledby="vp-items-title">
            {items.map((item, i) => (
              <ListItem
                key={`${item.name}-${String(i)}`}
                className="vp-items__row"
                label={item.name}
                description={
                  item.minutes === undefined
                    ? priceLabel(lang, item.priceCents)
                    : `${priceLabel(lang, item.priceCents)} · ${minutesLabel(lang, item.minutes)}`
                }
                endContent={
                  <IconButton
                    label={fill(t.removeItem, { name: item.name })}
                    variant="ghost"
                    icon={<Icon icon="close" aria-hidden />}
                    onClick={() => {
                      setItems((list) => list.filter((_, j) => j !== i));
                    }}
                  />
                }
              />
            ))}
          </List>
        </section>
      )}
    </WizardFrame>
  );
}
