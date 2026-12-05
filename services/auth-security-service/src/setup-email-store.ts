/**
 * The tables behind the email given on the setup page (migration 0016; src/db.ts
 * `postgresSetupEmailStore`, test/setup-email-helpers.ts its memory twin).
 */

import type { Envelope } from "@heydovo/contracts";

export interface NewSetupEmail {
  ticketId: string;
  userId: string;
  /** The email factor's id: also user-service's pending id (D-096 item 7). */
  factorId: string;
  factorStateId: string;
  addressHash: string;
  keyVersion: number;
  /** The confirm link; none while no sender can email it (D-146): the email then just waits. */
  link: { id: string; tokenHash: string; minutes: number } | undefined;
  /** From the factor page: the email waits, and this `security.factor_added` goes to the outbox. */
  added?: Envelope;
  /** A resumed setup's ticket (D-147): it waits, but never replaces a confirmed email. */
  keepConfirmed?: boolean;
}

export interface ConfirmLinkRow {
  linkId: string;
  userId: string;
  expiresAt: Date;
  usedAt: Date | undefined;
  factorId: string;
  /** Not confirmed, removed or cancelled yet. */
  open: boolean;
}

export interface SetupEmailStore {
  /**
   * In one transaction: the ticket's email use (`used` when gone), the person's unconfirmed email
   * replaced (a confirmed one refuses: `confirmed`; one from the factor page still waiting its 72
   * hours refuses: `waiting`, D-104 item 7), the confirm link (if any), the email and its waiting factor. A
   * refusal changes nothing.
   */
  add(
    email: NewSetupEmail,
  ): Promise<{ expiresAt: Date | undefined } | "used" | "confirmed" | "waiting">;
  findConfirm(tokenHash: string): Promise<ConfirmLinkRow | undefined>;
  /**
   * In one transaction: the link used (`used` when not live), the email confirmed and counting from
   * now (`gone` when replaced or cancelled). A refusal changes nothing.
   */
  confirm(linkId: string, factorId: string): Promise<"confirmed" | "used" | "gone">;
}
