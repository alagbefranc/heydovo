"use client";

import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import type { ReactNode } from "react";

import type { ObjectName } from "../lib/photos";
import { StudioObject } from "./PhotoSlot";

/** A page's whole state when it has nothing to show or open: why, and the one way on. */
export function Notice({
  object,
  title,
  body,
  action,
}: {
  object: ObjectName;
  title: string;
  body: string;
  action: { label: string; href?: string; onClick?: () => void };
}): ReactNode {
  return (
    <EmptyState
      className="vp-state"
      headingLevel={2}
      icon={<StudioObject name={object} />}
      title={title}
      description={body}
      actions={
        <Button className="vp-btn vp-btn--secondary" variant="secondary" size="lg" {...action} />
      }
    />
  );
}
