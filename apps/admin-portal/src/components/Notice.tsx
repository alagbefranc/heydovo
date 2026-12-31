import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";

import { WORDS } from "../lib/words";

/** The studio photographs in use (public/photos/objects, the vendor portal's). */
type ObjectName = "checklist" | "clock" | "keys" | "sign";

/** A page's whole state when it has nothing to show or open: why, and the way on. */
export function Notice({
  object,
  title,
  body,
  actions,
  reference,
  level = 1,
}: {
  object: ObjectName;
  title: string;
  body: string;
  actions?: ReactNode;
  /** The id a refusal is logged under, to read out to whoever looks into it. */
  reference?: string | undefined;
  level?: 1 | 2;
}): ReactNode {
  return (
    <div className="ap-state">
      <EmptyState
        headingLevel={level}
        icon={
          <img
            className="ap-object"
            src={`/photos/objects/${object}.webp`}
            alt=""
            width={112}
            height={112}
            decoding="async"
            draggable={false}
          />
        }
        title={title}
        description={body}
        actions={actions}
      />
      {reference === undefined ? null : (
        <Text as="p" color="secondary" className="ap-ref">
          {WORDS.reference} <span className="ap-ref__id">{reference}</span>
        </Text>
      )}
    </div>
  );
}
