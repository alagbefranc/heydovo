"use client";

import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useState } from "react";

import { type Output, newIdempotencyKey } from "../lib/api";
import { fill } from "../lib/i18n";
import { canAddCard, cardSpoken, withDefault, withoutCard } from "../lib/vault";
import {
  ASKS_PIN_WHEN_LOST,
  CHANGE_HANDLED,
  CHANGE_PIN_HANDLED,
  type VaultChange,
  changeKeys,
  changeRefusal,
} from "../lib/vault-flow";
import { PIN_CALL, type RunOptions, useAction, usePage } from "./context";
import { CardForm } from "./PayForm";
import { PinStep } from "./steps";
import { ActionBar, MainButton, Notice, QuietButton, Screen, StateScreen } from "./ui";
import { VaultCards, type VaultCardView, VaultPoints, ViewOnlyNote } from "./VaultParts";

type Vault = Output<"getVault">;

type Step =
  | { kind: "open" }
  | { kind: "list" }
  | { kind: "change"; action: VaultChange; card: VaultCardView }
  | { kind: "add" }
  | { kind: "card"; clientSecret: string }
  | { kind: "adding" };

/**
 * Why the Vault can only be looked at, learnt from a refused change (D-089 readings): a freeze, or
 * the 24 hours after a PIN reset. A SIM-change block and a long-inactive reset close it instead
 * (BLOCKED, D-156 items 14 and 15), and a lock keeps it closed (item 6): full-page states.
 */
type ReadOnly = "frozen" | "hold";

const noop = () => undefined;

/** The run options for a call, from the rules (src/lib/vault-flow.ts). */
const lost = (call: keyof typeof ASKS_PIN_WHEN_LOST): RunOptions =>
  ASKS_PIN_WHEN_LOST[call] ? PIN_CALL : {};

/**
 * The Vault (D-089, D-156): the PIN once to open it, then the saved cards and Dovo Points; the PIN
 * again for each change (make default, remove, add a card; item 3), each giving a one-time pass
 * the wallet redeems. What a lost answer does, the idempotency keys and what each refusal does are
 * the rules in src/lib/vault-flow.ts. Stripe's card form is left by loading the link again
 * (`reopen`), so no PIN is typed in a document Stripe.js was loaded in (docs/SECURITY.md).
 */
export function VaultFlow(): ReactNode {
  const { api, t, locale, reopen } = usePage();
  const { busy, error, setError, run } = useAction();
  const [step, setStep] = useState<Step>({ kind: "open" });
  const [vault, setVault] = useState<Vault | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState<ReadOnly | null>(null);
  // Made once for the page (a lazy initial state), kept across renders.
  const [keys] = useState(() => changeKeys(newIdempotencyKey));

  const go = (next: Step, message: string | null = null) => {
    setError(undefined);
    setNotice(message);
    setStep(next);
  };
  // Back on the list the change is over: its keys are forgotten (src/lib/vault-flow.ts).
  const toList = (message: string | null = null) => {
    keys.clear();
    go({ kind: "list" }, message);
  };
  const askPinAgain = () => {
    setError("PIN_RESEND");
  };

  const open = (pin: string) =>
    void run(
      () => api.call("verifyVaultPin", { pin, action: "open" }),
      ({ vaultPass }) =>
        void run(
          () => api.call("getVault", { vaultPass }),
          (data) => {
            setVault(data);
            toList();
          },
          ["APPROVAL_INVALID"],
          askPinAgain,
          lost("getVault"),
        ),
      [],
      undefined,
      lost("verifyVaultPin"),
    );

  const apply = (current: Vault, action: VaultChange, card: VaultCardView, vaultPass: string) => {
    const name = cardSpoken(card, t);
    const refused = (code: string) => {
      const rule = changeRefusal(code);
      if (rule === null || rule.kind === "read_only") return;
      if (rule.dropKey) keys.drop(action, card.cardId);
      if (rule.kind === "pin_again") askPinAgain();
      else if (rule.kind === "card_gone") {
        // The wallet picks another default when the default goes: the page does not guess it, and
        // promises one only when a card is left.
        const result = withoutCard(current.cards, card.cardId);
        setVault({ ...current, cards: result.cards });
        toList(result.defaultMoved ? t.vaultCardGoneDefault : t.vaultCardGone);
      } else toList(t.vaultOpenHolds);
    };
    const body = {
      cardId: card.cardId,
      vaultPass,
      idempotencyKey: keys.get(action, card.cardId),
    };
    if (action === "set_default") {
      void run(
        () => api.call("setDefaultCard", body),
        () => {
          keys.drop(action, card.cardId);
          setVault({ ...current, cards: withDefault(current.cards, card.cardId) });
          toList(fill(t.vaultDefaultDone, { card: name }));
        },
        CHANGE_HANDLED.set_default,
        refused,
        lost("setDefaultCard"),
      );
      return;
    }
    void run(
      () => api.call("removeCard", body),
      () => {
        keys.drop(action, card.cardId);
        const result = withoutCard(current.cards, card.cardId);
        setVault({ ...current, cards: result.cards });
        toList(fill(result.defaultMoved ? t.vaultRemovedDefault : t.vaultRemoved, { card: name }));
      },
      CHANGE_HANDLED.remove_card,
      refused,
      lost("removeCard"),
    );
  };

  // A freeze or a reset hold said at a change's PIN: the list, view-only.
  const refusedAtPin = (code: string) => {
    const rule = changeRefusal(code);
    if (rule?.kind === "read_only") setReadOnly(rule.reason);
    toList();
  };

  const change = (current: Vault, action: VaultChange, card: VaultCardView, pin: string) =>
    void run(
      () => api.call("verifyVaultPin", { pin, action, cardId: card.cardId }),
      ({ vaultPass }) => {
        apply(current, action, card, vaultPass);
      },
      CHANGE_PIN_HANDLED,
      refusedAtPin,
      lost("verifyVaultPin"),
    );

  const add = (pin: string) =>
    void run(
      () => api.call("verifyVaultPin", { pin, action: "add_card" }),
      ({ vaultPass }) =>
        void run(
          () => api.call("startCardSetup", { vaultPass }),
          ({ clientSecret }) => {
            go({ kind: "card", clientSecret });
          },
          ["APPROVAL_INVALID", "LIMIT_EXCEEDED"],
          (code) => {
            if (code === "LIMIT_EXCEEDED") toList(t.vaultFull);
            else askPinAgain();
          },
          lost("startCardSetup"),
        ),
      CHANGE_PIN_HANDLED,
      refusedAtPin,
      lost("verifyVaultPin"),
    );

  if (step.kind === "adding") {
    // Stripe.js ran in this document: the Vault opens again as a new page (its cards are read
    // again with a new PIN; the new card is the wallet's webhook's to save).
    return (
      <StateScreen title={t.vaultAddingTitle} body={t.vaultAddingBody} art="hourglass">
        <MainButton type="button" label={t.vaultOpenButton} onClick={reopen} />
      </StateScreen>
    );
  }

  if (step.kind === "open" || vault === null) {
    return (
      // Each step is its own Screen (`key`), so its heading takes focus even when two steps share a
      // title (the PIN to open and the list; the add PIN and the card form).
      <Screen key="open" title={t.vaultTitle} lede={t.vaultOpenBody} art="key">
        <PinStep action={t.vaultOpenButton} busy={busy} serverError={error} onSubmit={open} />
      </Screen>
    );
  }

  if (step.kind === "change") {
    const { action, card } = step;
    const removing = action === "remove_card";
    const name = cardSpoken(card, t);
    return (
      <Screen
        key="change"
        title={removing ? t.vaultRemoveTitle : t.vaultDefaultTitle}
        lede={fill(removing ? t.vaultRemoveBody : t.vaultDefaultBody, { card: name })}
        art="key"
      >
        <PinStep
          action={removing ? t.vaultRemoveButton : t.vaultDefaultButton}
          busy={busy}
          serverError={error}
          onSubmit={(pin) => {
            change(vault, action, card, pin);
          }}
        >
          <QuietButton
            label={removing ? t.vaultKeep : t.back}
            disabled={busy}
            onClick={() => {
              toList();
            }}
          />
        </PinStep>
      </Screen>
    );
  }

  if (step.kind === "add") {
    return (
      <Screen key="add" title={t.vaultAddTitle} lede={t.vaultAddBody} art="key">
        <PinStep action={t.continue} busy={busy} serverError={error} onSubmit={add}>
          <QuietButton
            label={t.back}
            disabled={busy}
            onClick={() => {
              toList();
            }}
          />
        </PinStep>
      </Screen>
    );
  }

  if (step.kind === "card") {
    return (
      <Screen key="card" title={t.vaultAddTitle} art="wallet">
        <CardForm
          mode="setup"
          clientSecret={step.clientSecret}
          heading={t.vaultCardHeading}
          note={t.vaultCardNote}
          actionLabel={t.vaultSaveCard}
          failedText={t.vaultSaveFailed}
          onDone={() => {
            go({ kind: "adding" });
          }}
          // Nothing to ask the wallet again: the same SetupIntent can be confirmed again (a form
          // that failed to load is mounted again from the "try again" screen).
          onFailed={noop}
          checking={false}
          // Back loads the link again: the list's changes ask for the PIN, never beside Stripe.js.
          extra={(confirming) => (
            <QuietButton label={t.back} disabled={confirming} onClick={reopen} />
          )}
        />
      </Screen>
    );
  }

  const canChange = readOnly === null;
  const full = !canAddCard(vault.cards.length);
  const startChange = (action: VaultChange) => (card: VaultCardView) => {
    go({ kind: "change", action, card });
  };
  return (
    <Screen key="list" title={t.vaultTitle} art="wallet">
      {notice === null ? null : <Notice>{notice}</Notice>}
      {readOnly === null ? null : <ViewOnlyNote reason={readOnly} t={t} />}
      <VaultCards
        cards={vault.cards}
        t={t}
        now={new Date()}
        busy={busy}
        {...(canChange
          ? { onMakeDefault: startChange("set_default"), onRemove: startChange("remove_card") }
          : {})}
      />
      {canChange && full ? (
        <Text as="p" color="secondary" className="sp-hint">
          {t.vaultFull}
        </Text>
      ) : null}
      <VaultPoints points={vault.points} t={t} locale={locale} />
      {canChange && !full ? (
        <ActionBar>
          <MainButton
            type="button"
            label={t.vaultAdd}
            onClick={() => {
              go({ kind: "add" });
            }}
          />
        </ActionBar>
      ) : null}
    </Screen>
  );
}
