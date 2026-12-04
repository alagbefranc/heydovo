import { render, TEMPLATES } from "@heydovo/contracts";
import type { ButtonKind, Locale, TemplateKey } from "@heydovo/contracts";

/**
 * Outgoing messages in the channel-neutral model of `message.send` (this folder's CLAUDE.md, "Rich
 * replies"). Templates are code and carry the complete plain text; buttons are added only where the
 * template has a rich form and our code knows the id.
 */
export interface Outgoing {
  text: string;
  buttons?: { id: string; label: string }[];
  linkButton?: { label: string; url: string };
  /** The template it came from, or "model" for a reply that passed the reply filter. */
  source: TemplateKey | "model";
}

export function fromTemplate(
  key: TemplateKey,
  locale: Locale,
  vars: Record<string, unknown>,
  ids: Partial<Record<ButtonKind, string>> = {},
): Outgoing {
  // `render` validates the variables against the template's own schema.
  const rendered = render(TEMPLATES[key] as Parameters<typeof render>[0], locale, vars as never);
  const out: Outgoing = { text: rendered.text, source: key };
  const buttons = (rendered.rich?.buttons ?? []).flatMap((button) => {
    const id = ids[button.kind];
    return id === undefined ? [] : [{ id, label: button.label.slice(0, 20) }];
  });
  if (buttons.length > 0) out.buttons = buttons;
  return out;
}
