"use client";

import { List, ListItem } from "@astryxdesign/core/List";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Text } from "@astryxdesign/core/Text";
import type { Locale } from "@heydovo/contracts";
import { type ReactNode, useId } from "react";

import type { Output } from "../lib/api";
import { type Messages, fill } from "../lib/i18n";
import {
  arrivalDay,
  brandName,
  cardLabel,
  cardSpoken,
  expiry,
  formatPoints,
  isExpired,
} from "../lib/vault";

/**
 * The Vault's pieces that only draw (direction C; references in apps/secure-pages/CLAUDE.md):
 * unboxed hairline rows, the brand in text and the last 4 (never a logo), a small ink "Default"
 * mark (never a blue fill), small text actions; Dovo Points as a big left-aligned number. They take
 * the words and the language as props, like OrderSummary, so they are tested without a page.
 */

export type VaultCardView = Output<"getVault">["cards"][number];
export type VaultPointsView = Output<"getVault">["points"];
export type CardChoiceView = Output<"listCards">["cards"][number];

/** The ink "Default" mark beside a card's name. */
function DefaultMark({ t }: { t: Messages }): ReactNode {
  return <span className="sp-mark">{t.vaultDefault}</span>;
}

/**
 * A card as written ("Visa •••• 4242") and, for a screen reader, as said ("Visa ending in 4242"):
 * the dots are hidden from it, the spoken words from the eye.
 */
function CardText({ card, t }: { card: { brand: string; last4: string }; t: Messages }): ReactNode {
  return (
    <>
      <span aria-hidden="true">{cardLabel(card, t)}</span>
      <span className="sp-visually-hidden">{cardSpoken(card, t)}</span>
    </>
  );
}

/**
 * A card as written, for a control's name (a radio's label): only the dots are hidden, so the name
 * is the visible words ("Visa 4242") and a voice user says what they see (WCAG 2.5.3).
 */
function CardWords({
  card,
  t,
}: {
  card: { brand: string; last4: string };
  t: Messages;
}): ReactNode {
  return (
    <>
      {brandName(card.brand, t.vaultCardGeneric)} <span aria-hidden="true">••••</span> {card.last4}
    </>
  );
}

function CardName({
  card,
  t,
  inControl = false,
}: {
  card: { brand: string; last4: string; isDefault: boolean };
  t: Messages;
  /** The name of a control (a radio): only the dots hidden (`CardWords`). */
  inControl?: boolean;
}): ReactNode {
  return (
    <span className="sp-card__name">
      {inControl ? <CardWords card={card} t={t} /> : <CardText card={card} t={t} />}
      {card.isDefault ? (
        <>
          {" "}
          <DefaultMark t={t} />
        </>
      ) : null}
    </span>
  );
}

/**
 * The saved cards. With `onMakeDefault` and `onRemove`, each row offers Remove and the others Make
 * default (each named for a screen reader: "Remove Visa ending in 4242"); without them (a read-only
 * Vault) the rows only show.
 */
export function VaultCards({
  cards,
  t,
  now,
  onMakeDefault,
  onRemove,
  busy = false,
}: {
  cards: readonly VaultCardView[];
  t: Messages;
  now: Date;
  onMakeDefault?: (card: VaultCardView) => void;
  onRemove?: (card: VaultCardView) => void;
  busy?: boolean;
}): ReactNode {
  const headingId = useId();
  return (
    <section className="sp-vault-section" aria-labelledby={headingId}>
      <h2 id={headingId} className="sp-section-heading">
        {t.vaultCardsHeading}
      </h2>
      {cards.length === 0 ? (
        <Text as="p" color="secondary" className="sp-empty">
          {t.vaultCardsEmpty}
        </Text>
      ) : (
        <List density="balanced" edge="flush" className="sp-cards">
          {cards.map((card) => {
            const date = expiry(card.expMonth, card.expYear);
            const expired = isExpired(card.expMonth, card.expYear, now);
            const spoken = cardSpoken(card, t);
            const actions =
              onRemove === undefined ? null : (
                <span className="sp-card__actions">
                  {card.isDefault || onMakeDefault === undefined ? null : (
                    <button
                      type="button"
                      className="sp-text-action"
                      aria-label={fill(t.vaultMakeDefaultLabel, { card: spoken })}
                      disabled={busy}
                      onClick={() => {
                        onMakeDefault(card);
                      }}
                    >
                      {t.vaultMakeDefault}
                    </button>
                  )}
                  <button
                    type="button"
                    className="sp-text-action"
                    aria-label={fill(t.vaultRemoveLabel, { card: spoken })}
                    disabled={busy}
                    onClick={() => {
                      onRemove(card);
                    }}
                  >
                    {t.vaultRemove}
                  </button>
                </span>
              );
            // The actions sit in one row under the expiry ("make default · remove"), so the
            // card's name keeps its line whatever the row offers.
            return (
              <ListItem
                key={card.cardId}
                className="sp-card"
                label={<CardName card={card} t={t} />}
                description={
                  <>
                    <span className="sp-card__expiry">
                      {fill(expired ? t.vaultExpired : t.vaultExpires, { date })}
                    </span>
                    {actions}
                  </>
                }
              />
            );
          })}
        </List>
      )}
    </section>
  );
}

/** Dovo Points: the balance as a big number, then the points still arriving (D-089). */
export function VaultPoints({
  points,
  t,
  locale,
}: {
  points: VaultPointsView;
  t: Messages;
  locale: Locale;
}): ReactNode {
  const headingId = useId();
  const none = points.balance === 0 && points.arriving.length === 0;
  return (
    <section className="sp-vault-section" aria-labelledby={headingId}>
      <h2 id={headingId} className="sp-section-heading">
        {t.vaultPointsHeading}
      </h2>
      {none ? (
        <Text as="p" color="secondary" className="sp-empty">
          {t.vaultPointsNone}
        </Text>
      ) : (
        <>
          <p className="sp-points__balance">{formatPoints(points.balance, locale)}</p>
          {points.balance < 0 ? (
            <Text as="p" color="secondary" className="sp-points__note">
              {t.vaultPointsBelowZero}
            </Text>
          ) : null}
          {points.arriving.length === 0 ? null : (
            <List density="balanced" edge="flush" className="sp-arriving">
              {points.arriving.map((a, i) => (
                <ListItem
                  key={`${a.arrivesAt}-${String(i)}`}
                  label={fill(t.vaultPointsArriving, {
                    points: formatPoints(a.points, locale),
                    date: arrivalDay(a.arrivesAt, locale),
                  })}
                />
              ))}
            </List>
          )}
        </>
      )}
    </section>
  );
}

/**
 * The approve page's payment row (D-156 item 8): the card the PIN approves, and Change when the
 * customer has another saved card to choose for this order.
 */
export function PayingWith({
  card,
  t,
  onChange,
}: {
  card: CardChoiceView;
  t: Messages;
  onChange?: () => void;
}): ReactNode {
  return (
    <div className="sp-paying">
      <div className="sp-paying__text">
        <span className="sp-paying__label">{t.approvePayingWith}</span>
        <span className="sp-paying__card">
          <CardText card={card} t={t} />
        </span>
      </div>
      {onChange === undefined ? null : (
        <button
          type="button"
          className="sp-text-action"
          aria-label={t.approveChangeLabel}
          onClick={onChange}
        >
          {t.approveChange}
        </button>
      )}
    </div>
  );
}

/** Choosing a saved card for this order only (never the default): one radio per card. */
export function CardChoice({
  cards,
  chosen,
  t,
  onChange,
}: {
  cards: readonly CardChoiceView[];
  chosen: string;
  t: Messages;
  onChange: (cardId: string) => void;
}): ReactNode {
  return (
    <div className="sp-choice">
      <RadioList label={t.approveChooseLabel} isLabelHidden value={chosen} onChange={onChange}>
        {cards.map((card) => (
          <RadioListItem
            key={card.cardId}
            value={card.cardId}
            label={<CardName card={card} t={t} inControl />}
          />
        ))}
      </RadioList>
    </div>
  );
}

/**
 * Why the Vault can only be looked at (a freeze, or the 24 hours after a PIN reset): drawn in ink on
 * the soft grey, like the cards and the radio (owner, 2026-12-07); blue stays for links and small
 * marks. The PIN reset's own 24-hour notice keeps Astryx's info Banner.
 */
export function ViewOnlyNote({ reason, t }: { reason: "frozen" | "hold"; t: Messages }): ReactNode {
  return (
    <div className="sp-ink-note" role="status">
      <p className="sp-ink-note__title">{t.vaultReadOnlyTitle}</p>
      <p className="sp-ink-note__body">
        {reason === "frozen" ? t.vaultReadOnlyFrozen : t.vaultReadOnlyHold}
      </p>
    </div>
  );
}
