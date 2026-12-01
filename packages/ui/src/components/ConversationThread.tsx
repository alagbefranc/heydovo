import { Badge } from "@astryxdesign/core/Badge";
import type { ReactNode } from "react";

import { type DisplayLocale, formatCad, sumCents } from "../money";
import { DovoAvatar } from "./Wordmark";

export interface ReceiptLine {
  label: string;
  /** Integer cents (CLAUDE.md rule 11). */
  cents: number;
}

export interface Receipt {
  intro: ReactNode;
  /** The items, then (after a hairline) delivery, the service fee and tax. */
  items: readonly ReceiptLine[];
  fees: readonly ReceiptLine[];
  /** e.g. "Total, from your wallet". The amount is the sum of every line, computed here. */
  totalLabel: string;
  question: ReactNode;
}

export type ThreadMessage =
  | { from: "customer"; text: ReactNode }
  | { from: "dovo"; text: ReactNode }
  | { from: "dovo"; receipt: Receipt }
  | { from: "system"; text: ReactNode };

export interface ConversationThreadProps {
  locale: DisplayLocale;
  /** Header: "Dovo" and its line ("AI assistant · by text"). */
  name: string;
  subtitle: string;
  /** The badge that marks the thread as an example ("Example order"). */
  badge: string;
  /** Accessible name of the message list. */
  listLabel: string;
  /** Visible sender labels: the sender is shown by side and label, never by colour alone. */
  senders: { customer: string; dovo: string };
  messages: readonly ThreadMessage[];
  /** Small print under the thread, e.g. which amounts are examples. */
  caption: ReactNode;
  className?: string;
}

function ReceiptView({ receipt, locale }: { receipt: Receipt; locale: DisplayLocale }): ReactNode {
  const total = sumCents([...receipt.items, ...receipt.fees].map((line) => line.cents));
  return (
    <>
      <p className="hd-receipt__intro">{receipt.intro}</p>
      <dl className="hd-receipt">
        {receipt.items.map((line) => (
          <div key={line.label} className="hd-receipt__row">
            <dt>{line.label}</dt>
            <dd>{formatCad(line.cents, locale)}</dd>
          </div>
        ))}
        {receipt.fees.map((line, index) => (
          <div
            key={line.label}
            className={index === 0 ? "hd-receipt__row hd-receipt__row--rule" : "hd-receipt__row"}
          >
            <dt>{line.label}</dt>
            <dd>{formatCad(line.cents, locale)}</dd>
          </div>
        ))}
        <div className="hd-receipt__row hd-receipt__row--rule hd-receipt__row--total">
          <dt>{receipt.totalLabel}</dt>
          <dd>{formatCad(total, locale)}</dd>
        </div>
      </dl>
      <p className="hd-receipt__question">{receipt.question}</p>
    </>
  );
}

/**
 * A static example conversation (critique.md item 7: no staggered reveal): customer bubbles on the
 * right in the tint, Dovo's on the left in soft grey, each with a 1 px hairline and a sender label
 * (research.md §4.0). One Dovo message can carry an order summary with tabular figures; its total
 * is computed from its lines so the example's arithmetic is always right.
 */
export function ConversationThread({
  locale,
  name,
  subtitle,
  badge,
  listLabel,
  senders,
  messages,
  caption,
  className,
}: ConversationThreadProps): ReactNode {
  return (
    <figure className={className === undefined ? "hd-thread" : `hd-thread ${className}`}>
      <div className="hd-thread__frame">
        <div className="hd-thread__header">
          <DovoAvatar />
          <div className="hd-thread__who">
            <p className="hd-thread__name">{name}</p>
            <p className="hd-thread__subtitle">{subtitle}</p>
          </div>
          <Badge label={badge} />
        </div>
        <ol className="hd-thread__list" aria-label={listLabel}>
          {messages.map((message, index) => {
            const key = String(index);
            if (message.from === "system") {
              return (
                <li key={key} className="hd-thread__system">
                  {message.text}
                </li>
              );
            }
            const side = message.from === "customer" ? "customer" : "dovo";
            const isReceipt = "receipt" in message;
            return (
              <li key={key} className={`hd-msg hd-msg--${side}${isReceipt ? " hd-msg--wide" : ""}`}>
                <span className="hd-msg__sender">
                  {side === "customer" ? senders.customer : senders.dovo}
                </span>
                {isReceipt ? (
                  <div className="hd-msg__bubble">
                    <ReceiptView receipt={message.receipt} locale={locale} />
                  </div>
                ) : (
                  <p className="hd-msg__bubble">{message.text}</p>
                )}
              </li>
            );
          })}
        </ol>
        <p className="hd-thread__caption">{caption}</p>
      </div>
    </figure>
  );
}
