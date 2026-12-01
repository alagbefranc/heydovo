"use client";

import { Button } from "@astryxdesign/core/Button";
import { type ReactNode, useEffect, useState } from "react";

import { CopyIcon } from "./icons";

type Outcome = "idle" | "copied" | "fallback";

/**
 * Copies Dovo's number (research.md §5.2). The button keeps one label and one accessible name
 * ("Copy" / "Copy the number": the name starts with the visible word, WCAG 2.5.3); the result is a
 * status line under it, `aria-live="polite"`, so a screen reader hears it: "Copied", or, without
 * the Clipboard API (an old browser, or a page not served over HTTPS), the number is selected on
 * the page and the line says to copy it from there. It never claims a copy that did not happen.
 */
export function CopyNumber({
  value,
  targetId,
  label,
  name,
  copied,
  fallback,
}: {
  /** What goes on the clipboard (E.164). */
  value: string;
  /** The element showing the number, selected when the clipboard is unavailable. */
  targetId: string;
  label: string;
  name: string;
  copied: string;
  fallback: string;
}): ReactNode {
  const [outcome, setOutcome] = useState<Outcome>("idle");
  useEffect(() => {
    if (outcome !== "copied") return undefined;
    const timer = setTimeout(() => {
      setOutcome("idle");
    }, 4000);
    return () => {
      clearTimeout(timer);
    };
  }, [outcome]);

  function selectNumber(): void {
    const target = document.getElementById(targetId);
    const selection = window.getSelection();
    if (target === null || selection === null) return;
    const range = document.createRange();
    range.selectNodeContents(target);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  return (
    <>
      <Button
        label={label}
        aria-label={name}
        variant="ghost"
        size="md"
        className="pill-outline start__small-button"
        icon={<CopyIcon />}
        clickAction={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setOutcome("copied");
          } catch {
            selectNumber();
            setOutcome("fallback");
          }
        }}
      />
      <p className="start__copy-status" aria-live="polite">
        {outcome === "copied" ? copied : outcome === "fallback" ? fallback : ""}
      </p>
    </>
  );
}
