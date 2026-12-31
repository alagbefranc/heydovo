import type { ReactNode } from "react";

import type { LandingCopy, OrderCard, PhoneMessage } from "../../content/types";
import { formatCad, sumCents } from "../../lib/money";
import { CHAT_PHOTO, MASCOT } from "../../lib/photos";

/**
 * The example order in an iPhone's Messages, as Dovo would reach an iPhone over RCS (only where the
 * carrier supports business RCS; launch claim `rcs-rich-card`): the customer's bubbles green and
 * Dovo's grey (the owner, 2026-12-06, D-155). The phone is drawn in CSS (landing.css, "The phone"),
 * with no Apple artwork. Dovo's order summary is an RCS rich card: a photo (an illustration, never
 * a real store's), the lines with the total computed from them, and two of the summary's buttons
 * (docs/CONVERSATION.md); the customer still answers in their own words. The conversation scrolls
 * inside the screen (a named region a keyboard can reach); senders are named for screen readers,
 * so the side is never the only cue. The badge and small print under the phone mark it as an
 * example.
 */
export function PhoneConversation({ copy }: { copy: LandingCopy }): ReactNode {
  const { thread } = copy;
  return (
    <figure className="phone-figure">
      <div className="phone" id="cinema-example">
        <span className="phone__button phone__button--action" aria-hidden="true" />
        <span className="phone__button phone__button--up" aria-hidden="true" />
        <span className="phone__button phone__button--down" aria-hidden="true" />
        <span className="phone__button phone__button--side" aria-hidden="true" />
        <div className="phone__screen">
          <StatusBar />
          <div className="ios-nav">
            <span className="ios-nav__back" aria-hidden="true">
              <svg viewBox="0 0 12 20" width="12" height="20" focusable="false">
                <path d="M10 2 2 10l8 8" />
              </svg>
            </span>
            <img
              className="ios-nav__avatar"
              src={MASCOT.avatar.src}
              width={MASCOT.avatar.width}
              height={MASCOT.avatar.height}
              alt=""
              aria-hidden="true"
              decoding="async"
              fetchPriority="low"
            />
            <p className="ios-nav__name">
              {thread.name}
              <svg viewBox="0 0 6 10" width="6" height="10" aria-hidden="true" focusable="false">
                <path d="m1 1 4 4-4 4" />
              </svg>
            </p>
            <p className="ios-nav__subtitle">{thread.subtitle}</p>
          </div>
          <div className="ios-scroll" role="region" aria-label={thread.listLabel} tabIndex={0}>
            <p className="ios-meta">
              <strong>{thread.channel}</strong> {thread.time}
            </p>
            <ol className="ios-thread">
              {thread.messages.map((message, index) => (
                <Message key={String(index)} message={message} copy={copy} />
              ))}
            </ol>
          </div>
          <div className="ios-compose" aria-hidden="true">
            <span className="ios-compose__plus">
              <svg viewBox="0 0 14 14" width="14" height="14" focusable="false">
                <path d="M7 1v12M1 7h12" />
              </svg>
            </span>
            <span className="ios-compose__field">
              {thread.compose}
              <svg viewBox="0 0 12 18" width="10" height="15" focusable="false">
                <rect x="3" y="1" width="6" height="10" rx="3" />
                <path d="M1 8a5 5 0 0 0 10 0M6 13v4" />
              </svg>
            </span>
          </div>
          <span className="ios-home" aria-hidden="true" />
        </div>
      </div>
      <figcaption className="phone-figure__caption">
        <span className="phone-figure__badge">{thread.badge}</span> {thread.caption}
      </figcaption>
    </figure>
  );
}

function Message({ message, copy }: { message: PhoneMessage; copy: LandingCopy }): ReactNode {
  const { senders } = copy.thread;
  if (message.from === "system") {
    return <li className="ios-system">{message.text}</li>;
  }
  if (message.from === "customer") {
    return (
      <li className="ios-msg ios-msg--customer">
        <p className="ios-bubble">
          <span className="visually-hidden">{`${senders.customer}: `}</span>
          {message.text}
        </p>
        {message.status === undefined ? null : (
          <span className="ios-msg__status" aria-hidden="true">
            {message.status}
          </span>
        )}
      </li>
    );
  }
  if ("card" in message) {
    return <CardMessage card={message.card} copy={copy} />;
  }
  return (
    <li className="ios-msg ios-msg--dovo">
      <p className="ios-bubble">
        <span className="visually-hidden">{`${senders.dovo}: `}</span>
        {message.text}
      </p>
    </li>
  );
}

function CardMessage({ card, copy }: { card: OrderCard; copy: LandingCopy }): ReactNode {
  const total = sumCents([...card.items, ...card.fees].map((line) => line.cents));
  const money = (cents: number): string => formatCad(cents, copy.htmlLang);
  return (
    <li className="ios-msg ios-msg--dovo ios-msg--card">
      <div className="ios-card">
        <span className="visually-hidden">{`${copy.thread.senders.dovo}: `}</span>
        <img
          className="ios-card__media"
          src={CHAT_PHOTO.src}
          width={CHAT_PHOTO.width}
          height={CHAT_PHOTO.height}
          alt={copy.thread.photoAlt}
          decoding="async"
          fetchPriority="low"
        />
        <div className="ios-card__body">
          <p className="ios-card__title">{card.title}</p>
          <p className="ios-card__store">{card.store}</p>
          <dl className="ios-card__lines">
            {card.items.map((line) => (
              <div key={line.label} className="ios-card__row">
                <dt>{line.label}</dt>
                <dd>{money(line.cents)}</dd>
              </div>
            ))}
            {card.fees.map((line, index) => (
              <div
                key={line.label}
                className={index === 0 ? "ios-card__row ios-card__row--rule" : "ios-card__row"}
              >
                <dt>{line.label}</dt>
                <dd>{money(line.cents)}</dd>
              </div>
            ))}
            <div className="ios-card__row ios-card__row--rule ios-card__total">
              <dt>{card.totalLabel}</dt>
              <dd>{money(total)}</dd>
            </div>
          </dl>
          <p className="ios-card__question">{card.question}</p>
        </div>
      </div>
      <ul className="ios-replies" aria-label={copy.thread.repliesLabel}>
        {card.replies.map((reply) => (
          <li key={reply} className="ios-replies__chip">
            {reply}
          </li>
        ))}
      </ul>
    </li>
  );
}

/** The status bar: 9:41, the Dynamic Island, signal, Wi-Fi and battery. Decorative. */
function StatusBar(): ReactNode {
  return (
    <div className="ios-status" aria-hidden="true">
      <span className="ios-status__time">9:41</span>
      <span className="ios-status__island" />
      <span className="ios-status__icons">
        <svg viewBox="0 0 18 12" width="17" height="11" focusable="false">
          <rect x="0" y="8" width="3" height="4" rx="1" />
          <rect x="5" y="5.5" width="3" height="6.5" rx="1" />
          <rect x="10" y="3" width="3" height="9" rx="1" />
          <rect x="15" y="0" width="3" height="12" rx="1" />
        </svg>
        <svg viewBox="0 0 16 12" width="15" height="11" focusable="false">
          <path d="M8 2.2c2.3 0 4.4.9 6 2.4l1.3-1.4A10.4 10.4 0 0 0 8 .3 10.4 10.4 0 0 0 .7 3.2L2 4.6a8.5 8.5 0 0 1 6-2.4Z" />
          <path d="M8 5.9c1.3 0 2.5.5 3.4 1.3l1.3-1.4A6.8 6.8 0 0 0 8 4a6.8 6.8 0 0 0-4.7 1.8l1.3 1.4C5.5 6.4 6.7 5.9 8 5.9Z" />
          <path d="m8 11.7 2.1-2.3A3 3 0 0 0 8 8.6a3 3 0 0 0-2.1.8L8 11.7Z" />
        </svg>
        <svg viewBox="0 0 27 13" width="25" height="12" focusable="false">
          <rect
            className="ios-status__battery-case"
            x="0.5"
            y="0.5"
            width="22"
            height="12"
            rx="3.5"
          />
          <rect x="2.5" y="2.5" width="18" height="8" rx="2" />
          <path d="M24.5 4.5v4c.8-.3 1.5-1.1 1.5-2s-.7-1.7-1.5-2Z" />
        </svg>
      </span>
    </div>
  );
}
