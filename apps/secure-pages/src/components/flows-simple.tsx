"use client";

import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { Text } from "@astryxdesign/core/Text";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { type Output, newIdempotencyKey } from "../lib/api";
import { fill } from "../lib/i18n";
import { useAction, usePage } from "./context";
import { Done, OtpStep } from "./steps";
import {
  ActionBar,
  LoadingScreen,
  MainButton,
  Notice,
  QuietButton,
  Screen,
  type SketchName,
  StepForm,
} from "./ui";

/**
 * A page whose only action is one button (D-075): opening the link does nothing, the POST happens
 * only when the button is tapped.
 */
function OneButton({
  title,
  body,
  label,
  art,
  onTap,
  busy,
  children,
}: {
  title: string;
  body: string;
  label: string;
  art: SketchName;
  onTap: () => void;
  busy: boolean;
  children?: ReactNode;
}): ReactNode {
  return (
    <Screen title={title} lede={body} art={art} centred>
      <StepForm onSubmit={onTap}>
        {children}
        <ActionBar>
          <MainButton label={label} busy={busy} />
        </ActionBar>
      </StepForm>
    </Screen>
  );
}

/** "That wasn't me" (§18, D-035): one tap freezes the account (or the staff phone). */
export function FreezeFlow({ title, body }: { title: string; body: string }): ReactNode {
  const { api, t } = usePage();
  const { busy, run } = useAction();
  const [frozen, setFrozen] = useState<Output<"freeze">["frozen"] | null>(null);
  if (frozen !== null) {
    return (
      <Done
        title={t.frozenDoneTitle}
        body={frozen === "staff_phone" ? t.staffFrozenDoneBody : t.frozenDoneBody}
        art="padlock"
      />
    );
  }
  return (
    <OneButton
      title={title}
      body={body}
      label={t.notMeButton}
      art="closed"
      busy={busy}
      onTap={() =>
        void run(
          () => api.call("freeze", {}),
          (data) => {
            setFrozen(data.frozen);
          },
        )
      }
    />
  );
}

/** Cancel a pending factor (D-079), with the freeze offered after. */
export function FactorCancelFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, run } = useAction();
  const [cancelled, setCancelled] = useState(false);
  if (cancelled) {
    return <FreezeFlow title={t.doneTitle} body={t.factorCancelDone} />;
  }
  return (
    <OneButton
      title={t.factorCancelTitle}
      body={t.factorCancelBody}
      label={t.factorCancelButton}
      art="closed"
      busy={busy}
      onTap={() =>
        void run(
          () => api.call("cancelFactor", {}),
          () => {
            setCancelled(true);
          },
        )
      }
    />
  );
}

/** Confirm an email from its mailbox (D-094 item 3): the button, never the opening, confirms. */
export function EmailConfirmFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, run } = useAction();
  const [done, setDone] = useState(false);
  if (done) return <Done title={t.doneTitle} body={t.emailConfirmDone} />;
  return (
    <OneButton
      title={t.emailConfirmTitle}
      body={t.emailConfirmBody}
      label={t.emailConfirmButton}
      art="envelope"
      busy={busy}
      onTap={() =>
        void run(
          () => api.call("confirmEmail", {}),
          () => {
            setDone(true);
          },
        )
      }
    />
  );
}

/**
 * The vendor one-tap action (D-074, D-075, D-090): names the store, the order ref and the action;
 * opening it does nothing. The button's route (api-gateway → useVendorActionLink → markReady or
 * pauseLocation) is not in the contracts yet, so the tap says to use the dashboard (docs/overnight
 * D5). The store name is display text from the link's creator, shown as text only.
 */
export function VendorActionFlow(): ReactNode {
  const { t, view } = usePage();
  const [tapped, setTapped] = useState(false);
  const action = view.vendorAction;
  if (action === undefined) {
    return <Done title={t.invalidTitle} body={t.invalidBody} art="unplugged" />;
  }
  const ready = action.action === "ready";
  const ref = action.orderRef ?? "";
  return (
    <OneButton
      title={
        ready
          ? fill(t.vendorReadyTitle, { ref })
          : fill(t.vendorPauseTitle, { store: action.storeName })
      }
      body={ready ? fill(t.vendorReadyBody, { store: action.storeName }) : t.vendorPauseBody}
      label={ready ? fill(t.vendorReadyButton, { ref }) : t.vendorPauseButton}
      art="shopfront"
      busy={false}
      onTap={() => {
        setTapped(true);
      }}
    >
      {tapped ? <Notice>{t.vendorUnavailable}</Notice> : null}
    </OneButton>
  );
}

/** Linked apps (§24): the list, and unlinking one stops it at once. */
export function ClientsFlow(): ReactNode {
  const { api, t, locale } = usePage();
  const { busy, run } = useAction();
  const [clients, setClients] = useState<Output<"listClients">["clients"] | null>(null);
  const started = useRef(false);
  // One key per client, kept across taps, so a retry of an unlink is the same unlink.
  const unlinkKeys = useRef(new Map<string, string>());
  const unlinkKey = (clientId: string): string => {
    let key = unlinkKeys.current.get(clientId);
    if (key === undefined) {
      key = newIdempotencyKey();
      unlinkKeys.current.set(clientId, key);
    }
    return key;
  };
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run(
      () => api.call("listClients", {}),
      (data) => {
        setClients(data.clients);
      },
    );
  }, [api, run]);
  if (clients === null) return <LoadingScreen label={t.loading} />;
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale === "fr" ? "fr-CA" : "en-CA", { dateStyle: "medium" }).format(
      new Date(iso),
    );
  return (
    <Screen title={t.clientsTitle} lede={t.clientsBody} art="ask">
      {clients.length === 0 ? (
        <EmptyState title={t.clientsEmpty} headingLevel={2} isCompact className="sp-empty" />
      ) : (
        <List density="balanced" edge="flush" className="sp-clients">
          {clients.map((c) => (
            <ListItem
              key={c.clientId}
              className="sp-client"
              label={<span className="sp-client__name">{c.clientName}</span>}
              description={
                <>
                  <span className="sp-client__scopes">
                    {c.scopes
                      .map((s) => (s === "read" ? t.clientsScopeRead : t.clientsScopeOrder))
                      .join(" · ")}
                    {" · "}
                    {fill(t.clientsLinked, { date: date(c.linkedAt) })}
                  </span>
                  <span className="sp-client__action">
                    <QuietButton
                      label={fill(t.clientsUnlink, { name: c.clientName })}
                      destructive
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () =>
                            api.call("unlinkClient", {
                              clientId: c.clientId,
                              idempotencyKey: unlinkKey(c.clientId),
                            }),
                          () => {
                            setClients((list) =>
                              (list ?? []).filter((x) => x.clientId !== c.clientId),
                            );
                          },
                        )
                      }
                    />
                  </span>
                </>
              }
            />
          ))}
        </List>
      )}
    </Screen>
  );
}

/** Privacy requests (PIPEDA, §22): the code, then access, portability or closing the account. */
export function PrivacyFlow(): ReactNode {
  const { api, t } = usePage();
  const { busy, run } = useAction();
  const [step, setStep] = useState<"otp" | "choose" | "confirmClose" | "done">("otp");
  const [message, setMessage] = useState(t.privacyRequested);
  const keys = useRef({
    access: newIdempotencyKey(),
    portability: newIdempotencyKey(),
    close: newIdempotencyKey(),
  });
  if (step === "otp")
    return (
      <OtpStep
        onDone={() => {
          setStep("choose");
        }}
      />
    );
  if (step === "done") return <Done title={t.doneTitle} body={message} />;
  const finish = (text: string) => () => {
    setMessage(text);
    setStep("done");
  };
  const request = (kind: "access" | "portability") => () =>
    void run(
      () => api.call("exportData", { kind, idempotencyKey: keys.current[kind] }),
      finish(t.privacyRequested),
    );
  if (step === "confirmClose") {
    return (
      <Screen
        title={t.privacyCloseConfirmTitle}
        lede={t.privacyCloseConfirmBody}
        art="closed"
        centred
      >
        <ActionBar>
          <MainButton
            type="button"
            label={t.privacyCancel}
            onClick={() => {
              setStep("choose");
            }}
          />
          <QuietButton
            label={t.privacyCloseConfirm}
            destructive
            disabled={busy}
            onClick={() =>
              void run(
                () =>
                  api.call("closeAccount", { mode: "delete", idempotencyKey: keys.current.close }),
                finish(t.privacyClosed),
                ["OPEN_ORDERS", "OPEN_HOLDS"],
                finish(t.privacyOpenOrders),
              )
            }
          />
        </ActionBar>
      </Screen>
    );
  }
  return (
    <Screen title={t.privacyTitle} lede={t.privacyBody} art="padlock">
      <div className="sp-actions">
        <QuietButton label={t.privacyAccess} onClick={request("access")} disabled={busy} />
        <QuietButton
          label={t.privacyPortability}
          onClick={request("portability")}
          disabled={busy}
        />
        <QuietButton
          label={t.privacyClose}
          onClick={() => {
            setStep("confirmClose");
          }}
          disabled={busy}
        />
      </div>
      <Text as="p" color="secondary" className="sp-hint">
        {t.privacyCorrect}
      </Text>
    </Screen>
  );
}
