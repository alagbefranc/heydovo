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
  /**
   * The `message.send` idempotency key, when it must name the message's own content: a secure link
   * a retried turn re-keys (a fresh token, the earlier one dead), whose new text the gateway would
   * otherwise drop as a repeat of the first (`withUrlDigest`, src/notices.ts). Otherwise the
   * turn's key and the message's place (`sendKeyFor`).
   */
  sendKey?: string;
  /**
   * A link text that withdraws any summary or cancel offer still waiting, stored before it goes
   * (src/conversation.ts): a late cancel's PIN page (D-188). The Vault link does the same by source.
   */
  withdraws?: true;
}

/** A message's `message.send` key: its own, or `<turn key>:out<index>`. */
export const sendKeyFor = (message: Outgoing, keyBase: string, index: number): string =>
  message.sendKey ?? `${keyBase}:out${String(index)}`;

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
