"use client";

import { Badge, type BadgeVariant } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import type { ISODateString } from "@astryxdesign/core/Calendar";
import { DateInput } from "@astryxdesign/core/DateInput";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { FileInput } from "@astryxdesign/core/FileInput";
import { List, ListItem } from "@astryxdesign/core/List";
import { Text } from "@astryxdesign/core/Text";
import { Timestamp } from "@astryxdesign/core/Timestamp";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post } from "../lib/client";
import {
  ACCEPT,
  CHOICES,
  type DocumentChoice,
  type DocumentStatus,
  type DocumentType,
  HEAD_BYTES,
  type SentDocument,
  checkFile,
  documentBody,
  downloadName,
  expiryError,
  fromBase64,
  readDocuments,
  toBase64,
  uploadErrorKey,
} from "../lib/documents";
import { type Lang, type Messages, MESSAGES, fill } from "../lib/i18n";
import { heroPhoto } from "../lib/photos";
import { type Group, groupOf, portalOf, readApplication, recallGroup } from "../lib/setup";
import { wizardProgress } from "../lib/steps";
import { readVendor } from "../lib/vendor";
import { Chips } from "./BusinessWizard";
import { StudioObject } from "./PhotoSlot";
import { Loading } from "./WhereWizard";
import { DoneScreen, WizardFrame } from "./WizardFrame";

/**
 * Get started "Your licence" (D-182 item 3, D-194, D-195; the reference lock's wizard card): what
 * the file is (chips), its expiry date, a drop zone that checks the type by the file's bytes and
 * the 10 MB limit before anything is sent, then Send. The file goes base64 in the JSON body to
 * vendor-service through the gateway: `uploadDocument` once the token carries the store (the owner
 * only), else `uploadApplicationDocument` (an applicant). Below, what was sent, with its status; a
 * store's files can be downloaded (never shown inline: an `application/octet-stream` Blob saved
 * with the download attribute). Done once one is sent.
 */
export function LicenceWizard({ lang }: { lang: Lang }): ReactNode {
  const [start, setStart] = useState<Start | "failed" | undefined>(undefined);
  useEffect(() => {
    const ended = (): void => {
      window.location.assign(`/${lang}/sign-in?r=ended`);
    };
    const kept = recallGroup(window.localStorage);
    void (async () => {
      const vendor = await post("/api/vendor-service/getVendor");
      if (vendor.status === 401) {
        ended();
        return;
      }
      // Only "no store on the token" (403, 404, or 503 under local dev as Landing reads it) means an
      // applicant; any other failure is a blip, never a reason to send an owner's file the wrong way.
      if (!vendor.ok && vendor.status !== 403 && vendor.status !== 404 && vendor.status !== 503) {
        setStart("failed");
        return;
      }
      const store = vendor.ok ? readVendor(vendor.body) : undefined;
      if (vendor.ok && store === undefined) {
        setStart("failed");
        return;
      }
      if (store !== undefined) {
        setStart({
          owner: true,
          group: groupOf(store.categories) ?? kept,
          documents: readDocuments(vendor.ok ? vendor.body : null),
        });
        return;
      }
      // No store on the token yet (D-023): the application's files, kind and status only.
      const application = await post("/api/vendor-service/getApplication");
      if (application.status === 401) {
        ended();
        return;
      }
      if (!application.ok && application.status !== 404) {
        setStart("failed");
        return;
      }
      setStart({
        owner: false,
        group: kept,
        documents:
          application.ok && readApplication(application.body) !== undefined
            ? readDocuments(application.body)
            : [],
      });
    })();
  }, [lang]);
  if (start === undefined) return <Loading label={MESSAGES[lang].loading} />;
  if (start === "failed") {
    const t = MESSAGES[lang];
    return (
      <EmptyState
        className="vp-state"
        headingLevel={1}
        icon={<StudioObject name="clock" />}
        title={t.loadFailedTitle}
        description={t.loadFailedBody}
        actions={
          <Button
            className="vp-btn vp-btn--secondary"
            label={t.tryAgain}
            variant="secondary"
            size="lg"
            onClick={() => {
              window.location.reload();
            }}
          />
        }
      />
    );
  }
  return <Licence lang={lang} start={start} />;
}

interface Start {
  /** The token carries the store: `uploadDocument`, and its files can be downloaded. */
  owner: boolean;
  group: Group | undefined;
  documents: SentDocument[];
}

interface Picked {
  file: File;
  /** The type its bytes say, when the page's check passed. */
  contentType: DocumentType | undefined;
  error: keyof Messages | undefined;
}

const newKey = (): string => `doc-${crypto.randomUUID()}`;

const BADGE: Record<DocumentStatus, BadgeVariant> = {
  pending: "neutral",
  approved: "success",
  rejected: "warning",
  expired: "warning",
};

function Licence({ lang, start }: { lang: Lang; start: Start }): ReactNode {
  const t = MESSAGES[lang];
  const title = useRef<HTMLHeadingElement>(null);
  const [choice, setChoice] = useState<DocumentChoice | undefined>(undefined);
  const [expiresAt, setExpiresAt] = useState<ISODateString | undefined>(undefined);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [sent, setSent] = useState<SentDocument[]>(start.documents);
  const [errors, setErrors] = useState<{
    kind?: keyof Messages | undefined;
    expiry?: keyof Messages | undefined;
    file?: keyof Messages | undefined;
  }>({});
  const [refusal, setRefusal] = useState<keyof Messages | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [done, setDone] = useState(false);
  // One key per file (with its kind and date): a retry repeats it, any change gets a new one.
  const key = useRef(newKey());

  const pick = async (value: File | File[] | null): Promise<void> => {
    // The file being sent stays the one picked until its answer is back.
    if (busy) return;
    key.current = newKey();
    setRefusal(undefined);
    const file = Array.isArray(value) ? (value[0] ?? null) : value;
    if (file === null) {
      setPicked(null);
      setErrors((e) => ({ ...e, file: undefined }));
      return;
    }
    const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
    const checked = checkFile(file, head);
    setPicked({
      file,
      contentType: checked.ok ? checked.contentType : undefined,
      error: checked.ok ? undefined : checked.error,
    });
    setErrors((e) => ({ ...e, file: checked.ok ? undefined : checked.error }));
  };

  const send = async (): Promise<void> => {
    if (busy) return;
    if (picked === null && sent.length > 0) {
      setDone(true);
      return;
    }
    const found = {
      kind: choice === undefined ? ("errKindNone" as const) : undefined,
      expiry: expiryError(expiresAt),
      file: picked === null ? ("errFileNone" as const) : picked.error,
    };
    setErrors(found);
    if (choice === undefined) {
      document.getElementById("vp-f-kind")?.focus();
      return;
    }
    if (found.expiry !== undefined || picked?.contentType === undefined) return;
    setBusy(true);
    setRefusal(undefined);
    const bytes = new Uint8Array(await picked.file.arrayBuffer());
    const contentType = picked.contentType;
    const body = (idempotencyKey: string) =>
      documentBody({
        choice,
        contentType,
        contentBase64: toBase64(bytes),
        expiresAt,
        idempotencyKey,
      });
    const path = start.owner
      ? "/api/vendor-service/uploadDocument"
      : "/api/vendor-service/uploadApplicationDocument";
    let answer = await post(path, body(key.current));
    if (!answer.ok && answer.code === "IDEMPOTENCY_KEY_REUSED") {
      // An earlier try under this key landed with another file (its answer was lost): this file
      // is new, so one try under a new key is safe.
      key.current = newKey();
      answer = await post(path, body(key.current));
    }
    setBusy(false);
    if (answer.status === 401) {
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    if (!answer.ok) {
      const message = uploadErrorKey(answer.code);
      // The file's own problems show under the drop zone; the rest above the form.
      if (message === "errFileType" || message === "errDocumentInvalid")
        setErrors((e) => ({ ...e, file: message }));
      else setRefusal(message);
      return;
    }
    const added = readDocuments({ documents: [answer.body] })[0];
    const row: SentDocument = {
      ...(added ?? { kind: "other", status: "pending" }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
    setSent((list) => [...list, row]);
    setAnnounce(fill(t.sentNow, { kind: t[`kind_${row.kind}`] }));
    setPicked(null);
    setExpiresAt(undefined);
    key.current = newKey();
  };

  const download = async (doc: SentDocument): Promise<void> => {
    if (doc.documentId === undefined) return;
    setRefusal(undefined);
    const answer = await post("/api/vendor-service/getDocumentFile", {
      documentId: doc.documentId,
    });
    if (answer.status === 401) {
      window.location.assign(`/${lang}/sign-in?r=ended`);
      return;
    }
    const file = answer.ok ? (answer.body as Record<string, unknown>) : undefined;
    if (
      file === undefined ||
      typeof file["contentBase64"] !== "string" ||
      typeof file["contentType"] !== "string"
    ) {
      setRefusal("errDownload");
      return;
    }
    // A download only, never shown from this origin: an opaque type, saved under our own name.
    let bytes: Uint8Array;
    try {
      bytes = fromBase64(file["contentBase64"]);
    } catch {
      setRefusal("errDownload");
      return;
    }
    const blob = new Blob([bytes.slice()], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = downloadName(doc.kind, file["contentType"]);
    link.rel = "noopener";
    link.click();
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
  };

  if (done)
    return (
      <DoneScreen
        lang={lang}
        object="licence-card"
        title={t.doneTitle}
        body={t.licence_done_body}
        toast={t.licence_toast}
        next={{ label: t[portalOf(start.group).copy.where.cta], href: `/${lang}/setup/where` }}
      />
    );

  const finishing = picked === null && sent.length > 0;
  // The niches with this card (every service vendor, D-196); an applicant on another device has
  // no answer kept, and this page is a service vendor's step.
  const group = portalOf(start.group).cards.includes("licence") ? start.group : "wellness";
  const today = new Date().toISOString().slice(0, 10) as ISODateString;

  return (
    <WizardFrame
      lang={lang}
      title={t.licenceTitle}
      titleRef={title}
      progress={wizardProgress(group, "licence", 0)}
      hero={heroPhoto(group)}
      refusal={refusal === undefined ? undefined : t[refusal]}
      back={{ href: `/${lang}` }}
      primary={
        <Button
          className="vp-btn"
          label={finishing ? t.finishFiles : t.sendFile}
          variant="primary"
          size="lg"
          type="submit"
          isLoading={busy}
        />
      }
      onSubmit={() => {
        void send();
      }}
    >
      <Text as="p" color="secondary" className="vp-wiz__lede">
        {t.licenceLede}
      </Text>
      <Chips
        name="kind"
        label={t.docKindLabel}
        hint={undefined}
        options={CHOICES.map((c) => ({ value: c, label: t[`doc_${c}`] }))}
        value={choice}
        error={errors.kind === undefined ? undefined : t[errors.kind]}
        isDisabled={busy}
        onChange={(value) => {
          setChoice(value as DocumentChoice | undefined);
          setErrors((e) => ({ ...e, kind: undefined }));
          key.current = newKey();
        }}
      />
      <DateInput
        id="vp-f-expiry"
        label={t.expiryLabel}
        isOptional
        value={expiresAt}
        min={today}
        presentation="popover"
        onChange={(value) => {
          // The date of the file being sent stays as sent, and so does its key.
          if (busy) return;
          setExpiresAt(value);
          setErrors((e) => ({ ...e, expiry: undefined }));
          key.current = newKey();
        }}
        {...(errors.expiry === undefined
          ? {}
          : { status: { type: "error", message: t[errors.expiry] }, statusVariant: "detached" })}
      />
      <FileInput
        id="vp-f-file"
        mode="dropzone"
        label={t.fileLabel}
        description={t.fileHint}
        placeholder={t.filePlaceholder}
        accept={ACCEPT}
        value={picked?.file ?? null}
        isLoading={busy}
        containerClassName="vp-drop"
        onChange={(value) => {
          void pick(value);
        }}
        {...(errors.file === undefined
          ? {}
          : { status: { type: "error", message: t[errors.file] }, statusVariant: "detached" })}
      />
      <VisuallyHidden role="status">{announce}</VisuallyHidden>
      {sent.length === 0 ? null : (
        <section className="vp-items" aria-labelledby="vp-sent-title">
          <Text as="h2" id="vp-sent-title" weight="semibold" className="vp-items__title">
            {t.sentTitle}
          </Text>
          <List className="vp-items__list" aria-labelledby="vp-sent-title">
            {sent.map((doc, i) => (
              <ListItem
                key={doc.documentId ?? `${doc.kind}-${String(i)}`}
                className="vp-items__row vp-doc"
                label={t[`kind_${doc.kind}`]}
                description={
                  <span className="vp-doc__meta">
                    <Badge
                      className="vp-badge"
                      variant={BADGE[doc.status]}
                      label={t[`docStatus_${doc.status}`]}
                    />
                    {doc.expiresAt === undefined ? null : (
                      <span>
                        {t.expires}{" "}
                        <Timestamp value={doc.expiresAt} format="date" timezoneID="UTC" />
                      </span>
                    )}
                  </span>
                }
                endContent={
                  start.owner && doc.documentId !== undefined ? (
                    <Button
                      label={t.download}
                      aria-label={fill(t.downloadLabel, { kind: t[`kind_${doc.kind}`] })}
                      variant="ghost"
                      size="md"
                      onClick={() => {
                        void download(doc);
                      }}
                    />
                  ) : undefined
                }
              />
            ))}
          </List>
        </section>
      )}
    </WizardFrame>
  );
}
