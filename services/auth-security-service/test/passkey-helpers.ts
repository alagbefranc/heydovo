import type { Envelope } from "@heydovo/contracts";

import { uuidv7 } from "../src/lib/ids";
import { LIVE_CHALLENGES } from "../src/passkey-store";
import type {
  ChallengeOwner,
  NewChallenge,
  NewTicket,
  PasskeyRow,
  PasskeyStore,
  PassUse,
} from "../src/passkey-store";
import { NOW, base64Url } from "./helpers";

/** A passkey as the memory store keeps it: the row and its factor state (0013). */
export interface StoredPasskey extends PasskeyRow {
  createdAt: Date;
  revokedAt: Date | undefined;
  /** Set when its sign count went back (a cloned authenticator): it stops counting. */
  flaggedAt: Date | undefined;
  /** When the factor starts counting; undefined while it waits (a factor added later, D-079). */
  countsFrom: Date | undefined;
  /** Added later from the factor page (0017): it waits 72 hours from here. */
  waitsFrom?: Date;
  cancelledAt: Date | undefined;
  cancelledBy: "customer" | "staff" | "freeze" | "replaced" | undefined;
}

/** A factor's state, as factor_state keeps it (both kinds). */
export interface FactorStateRow {
  countsFrom: Date | undefined;
  waitsFrom?: Date;
  cancelledAt: Date | undefined;
}

const WAIT_MS = 72 * 60 * 60_000;

/** The memory twin of src/db.ts `FACTOR_COUNTS`, without the pause during blocks (pgTAP 17). */
export const factorCounts = (row: FactorStateRow, now: number): boolean =>
  row.cancelledAt === undefined &&
  ((row.countsFrom !== undefined && row.countsFrom.getTime() <= now) ||
    (row.waitsFrom !== undefined && now - row.waitsFrom.getTime() >= WAIT_MS));

export interface StoredChallenge extends NewChallenge {
  createdAt: Date;
  usedAt: Date | undefined;
  passedAt: Date | undefined;
  passkeyId: string | undefined;
  passHash: string | undefined;
  passExpiresAt: Date | undefined;
  passUsedAt: Date | undefined;
}

export interface StoredTicket extends NewTicket {
  createdAt: Date;
  usedAt: Date | undefined;
  /** The ticket's email use (D-096 item 2; 0016). */
  emailUsedAt: Date | undefined;
  /** Its link is a `factor` link (0017), or `emailOnly` (0034). */
  waits: boolean;
}

export interface MemoryPasskeyStore extends PasskeyStore {
  passkeys: StoredPasskey[];
  challenges: StoredChallenge[];
  tickets: StoredTicket[];
  securityEvents: { subjectId: string; kind: string; detail: Record<string, unknown> }[];
  /** The `security.factor_added` events written with a waiting factor. */
  outbox: Envelope[];
}

const sameOwner = (a: ChallengeOwner, b: ChallengeOwner): boolean =>
  "linkId" in a
    ? "linkId" in b && a.linkId === b.linkId
    : "ticketId" in b && a.ticketId === b.ticketId;

/** A freeze, inside its transaction (src/freeze.ts): live tickets voided, both uses. */
export function voidTickets(store: MemoryPasskeyStore, userId: string, now: number): number {
  let n = 0;
  for (const ticket of store.tickets) {
    if (
      ticket.userId === userId &&
      (ticket.usedAt === undefined || ticket.emailUsedAt === undefined) &&
      ticket.expiresAt.getTime() > now
    ) {
      ticket.usedAt ??= new Date(now);
      ticket.emailUsedAt ??= new Date(now);
      n += 1;
    }
  }
  return n;
}

/** A freeze or the cancel link, inside its transaction: the factors that do not count yet. */
export function cancelPending(
  store: MemoryPasskeyStore,
  userId: string,
  now: number,
  by: "freeze" | "customer",
): number {
  let n = 0;
  for (const key of store.passkeys) {
    if (key.userId !== userId || key.cancelledAt !== undefined) continue;
    if (by === "customer" && key.waitsFrom === undefined) continue;
    if (!factorCounts(key, now)) {
      key.cancelledAt = new Date(now);
      key.cancelledBy = by;
      n += 1;
    }
  }
  return n;
}

/** The memory twin of the Postgres passkey store (src/db.ts): the same rules, kept in arrays. */
export function memoryPasskeyStore(
  now: () => number = () => NOW,
  purposeOf: (linkId: string) => string | undefined = () => undefined,
): MemoryPasskeyStore {
  const passkeys: StoredPasskey[] = [];
  const challenges: StoredChallenge[] = [];
  const tickets: StoredTicket[] = [];
  const securityEvents: MemoryPasskeyStore["securityEvents"] = [];
  const outbox: Envelope[] = [];
  const countsAlone = (row: StoredPasskey, rpId: string): boolean =>
    row.rpId === rpId &&
    row.revokedAt === undefined &&
    row.flaggedAt === undefined &&
    factorCounts(row, now());
  // Superseded once a newer passkey of the person counts (D-099 item 2; rows in creation order).
  const counts = (row: StoredPasskey, rpId: string): boolean =>
    countsAlone(row, rpId) &&
    !passkeys
      .slice(passkeys.indexOf(row) + 1)
      .some((newer) => newer.userId === row.userId && countsAlone(newer, rpId));
  const live = (row: StoredChallenge): boolean =>
    row.usedAt === undefined && row.expiresAt.getTime() > now();
  const livePass = (use: PassUse): StoredChallenge | undefined =>
    challenges.find((row) => {
      if (!("linkId" in row.owner) || row.owner.linkId !== use.linkId) return false;
      if (row.userId !== use.userId || row.ceremony !== "assert") return false;
      if (row.passHash !== use.passHash || row.passUsedAt !== undefined) return false;
      if (row.passExpiresAt === undefined || row.passExpiresAt.getTime() <= now()) return false;
      const passkey = passkeys.find((key) => key.id === row.passkeyId);
      return passkey?.userId === use.userId && counts(passkey, use.rpId);
    });
  return {
    passkeys,
    challenges,
    tickets,
    securityEvents,
    outbox,
    countingPasskeys(userId, rpId) {
      return Promise.resolve(
        passkeys
          .filter((row) => row.userId === userId && counts(row, rpId))
          .map((row) => ({ ...row, publicKey: row.publicKey.slice() })),
      );
    },
    startChallenge(challenge) {
      challenges.push({
        ...challenge,
        createdAt: new Date(now()),
        usedAt: undefined,
        passedAt: undefined,
        passkeyId: undefined,
        passHash: undefined,
        passExpiresAt: undefined,
        passUsedAt: undefined,
      });
      const open = challenges.filter(
        (row) =>
          sameOwner(row.owner, challenge.owner) &&
          row.ceremony === challenge.ceremony &&
          row.usedAt === undefined,
      );
      for (const row of open.slice(0, Math.max(0, open.length - LIVE_CHALLENGES))) {
        row.usedAt = new Date(now());
      }
      return Promise.resolve();
    },
    liveChallenges(owner, ceremony) {
      return Promise.resolve(
        challenges
          .filter((row) => sameOwner(row.owner, owner) && row.ceremony === ceremony && live(row))
          .map((row) => ({ id: row.id, userId: row.userId, challengeHash: row.challengeHash })),
      );
    },
    recordPass(pass) {
      const row = challenges.find((c) => c.id === pass.challengeId);
      const passkey = passkeys.find((key) => key.id === pass.passkeyId);
      if (row === undefined || !live(row) || passkey?.userId !== row.userId) {
        return Promise.resolve("lost" as const);
      }
      // Claimed first; then the sign count, compared with the stored one.
      const stored = passkey.signCount;
      if ((pass.newSignCount > 0 || stored > 0) && pass.newSignCount <= stored) {
        // The claim rolls back; the flag and its event are kept.
        passkey.flaggedAt ??= new Date(now());
        securityEvents.push({
          subjectId: row.userId,
          kind: "passkey_counter_regressed",
          detail: { passkeyId: passkey.id },
        });
        return Promise.resolve("regressed" as const);
      }
      row.usedAt = new Date(now());
      row.passedAt = new Date(now());
      row.passkeyId = pass.passkeyId;
      row.passHash = pass.passHash;
      row.passExpiresAt = pass.passExpiresAt;
      passkey.signCount = pass.newSignCount;
      return Promise.resolve("passed" as const);
    },
    hasFlagged(userId, rpId) {
      return Promise.resolve(
        passkeys.some(
          (row) =>
            row.userId === userId &&
            row.rpId === rpId &&
            row.revokedAt === undefined &&
            row.flaggedAt !== undefined &&
            row.cancelledAt === undefined &&
            row.countsFrom !== undefined &&
            row.countsFrom.getTime() <= now(),
        ),
      );
    },
    passValid(use) {
      return Promise.resolve(livePass(use) !== undefined);
    },
    usePass(use) {
      const row = livePass(use);
      if (row === undefined) return Promise.resolve(false);
      row.passUsedAt = new Date(now());
      return Promise.resolve(true);
    },
    issueTicket(ticket) {
      tickets.push({
        ...ticket,
        createdAt: new Date(now()),
        usedAt: undefined,
        emailUsedAt: undefined,
        waits: purposeOf(ticket.setupLinkId) === "factor" || ticket.emailOnly === true,
      });
      return Promise.resolve();
    },
    findTicketByHash(tokenHash) {
      const row = tickets.find((t) => t.tokenHash === tokenHash);
      return Promise.resolve(
        row === undefined
          ? undefined
          : {
              id: row.id,
              userId: row.userId,
              expiresAt: row.expiresAt,
              usedAt: row.usedAt,
              emailUsedAt: row.emailUsedAt,
              waits: row.waits,
              emailOnly: row.emailOnly === true,
            },
      );
    },
    register(ticketId, challengeId, passkey, factorEvent) {
      const ticket = tickets.find((t) => t.id === ticketId);
      const challenge = challenges.find((c) => c.id === challengeId);
      if (
        ticket === undefined ||
        ticket.usedAt !== undefined ||
        ticket.expiresAt.getTime() <= now() ||
        challenge === undefined ||
        !live(challenge) ||
        challenge.userId !== ticket.userId ||
        passkey.userId !== ticket.userId
      ) {
        return Promise.resolve("used" as const);
      }
      if (passkeys.some((key) => key.credentialId === passkey.credentialId)) {
        return Promise.resolve("duplicate" as const);
      }
      ticket.usedAt = new Date(now());
      challenge.usedAt = new Date(now());
      challenge.passedAt = new Date(now());
      challenge.passkeyId = passkey.id;
      passkeys.push({
        ...passkey,
        createdAt: new Date(now()),
        revokedAt: undefined,
        flaggedAt: undefined,
        ...(factorEvent === undefined
          ? { countsFrom: new Date(now()) }
          : { countsFrom: undefined, waitsFrom: new Date(now()) }),
        cancelledAt: undefined,
        cancelledBy: undefined,
      });
      if (factorEvent !== undefined) outbox.push(factorEvent);
      return Promise.resolve("ok" as const);
    },
  };
}

// --- A software authenticator: a P-256 passkey that signs real WebAuthn assertions -------------

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** One DER INTEGER from a big-endian unsigned value. */
function derInteger(value: Uint8Array): Uint8Array {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  let body: Uint8Array = value.slice(start);
  if ((body[0] ?? 0) & 0x80) body = concat(new Uint8Array([0]), body);
  return concat(new Uint8Array([0x02, body.length]), body);
}

/** WebCrypto's ECDSA signature is r || s; WebAuthn carries it as a DER SEQUENCE. */
function derSignature(raw: Uint8Array): Uint8Array {
  const body = concat(derInteger(raw.slice(0, 32)), derInteger(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

export interface SoftwarePasskey {
  credentialId: string;
  /** The COSE_Key (EC2, P-256, ES256) a registration would have stored. */
  publicKey: Uint8Array;
  counter: number;
  assert(options: {
    challenge: string;
    origin: string;
    rpId: string;
    userVerified?: boolean;
    type?: string;
    counter?: number;
  }): Promise<AssertionJson>;
  /** A registration (`navigator.credentials.create`) with attestation `none`. */
  register(options: {
    challenge: string;
    origin: string;
    rpId: string;
    userVerified?: boolean;
    type?: string;
  }): Promise<AttestationJson>;
}

export interface AttestationJson {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
  clientExtensionResults: Record<string, unknown>;
}

/** CBOR: a major type and length header. */
function cborHead(major: number, length: number): Uint8Array {
  if (length < 24) return new Uint8Array([(major << 5) | length]);
  if (length < 256) return new Uint8Array([(major << 5) | 24, length]);
  return new Uint8Array([(major << 5) | 25, length >> 8, length & 0xff]);
}
const cborText = (text: string): Uint8Array =>
  concat(cborHead(3, encoder.encode(text).length), encoder.encode(text));
const cborBytes = (bytes: Uint8Array): Uint8Array => concat(cborHead(2, bytes.length), bytes);

export interface AssertionJson {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; authenticatorData: string; signature: string };
  clientExtensionResults: Record<string, unknown>;
}

export async function softwarePasskey(): Promise<SoftwarePasskey> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const x = raw.slice(1, 33);
  const y = raw.slice(33, 65);
  // {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
  const publicKey = concat(
    new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    new Uint8Array([0x22, 0x58, 0x20]),
    y,
  );
  const rawCredentialId = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = base64Url(rawCredentialId);
  const passkey: SoftwarePasskey = {
    credentialId,
    publicKey,
    counter: 0,
    async assert(options) {
      const counter = options.counter ?? passkey.counter + 1;
      passkey.counter = counter;
      const clientData = encoder.encode(
        JSON.stringify({
          type: options.type ?? "webauthn.get",
          challenge: options.challenge,
          origin: options.origin,
          crossOrigin: false,
        }),
      );
      // Flags: user present (0x01), and user verified (0x04) unless told otherwise.
      const flags = options.userVerified === false ? 0x01 : 0x05;
      const count = new Uint8Array(4);
      new DataView(count.buffer).setUint32(0, counter);
      const authData = concat(
        await sha256(encoder.encode(options.rpId)),
        new Uint8Array([flags]),
        count,
      );
      const signed = concat(authData, await sha256(clientData));
      const signature = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signed),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: base64Url(clientData),
          authenticatorData: base64Url(authData),
          signature: base64Url(derSignature(signature)),
        },
        clientExtensionResults: {},
      };
    },

    async register(options) {
      const clientData = encoder.encode(
        JSON.stringify({
          type: options.type ?? "webauthn.create",
          challenge: options.challenge,
          origin: options.origin,
          crossOrigin: false,
        }),
      );
      // Flags: user present, attested credential data (0x40), user verified unless told otherwise.
      const flags = options.userVerified === false ? 0x41 : 0x45;
      const authData = concat(
        await sha256(encoder.encode(options.rpId)),
        new Uint8Array([flags, 0, 0, 0, 0]),
        new Uint8Array(16), // AAGUID: none
        new Uint8Array([0, rawCredentialId.length]),
        rawCredentialId,
        publicKey,
      );
      const attestationObject = concat(
        new Uint8Array([0xa3]),
        cborText("fmt"),
        cborText("none"),
        cborText("attStmt"),
        new Uint8Array([0xa0]),
        cborText("authData"),
        cborBytes(authData),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: base64Url(clientData),
          attestationObject: base64Url(attestationObject),
          transports: ["internal", "hybrid"],
        },
        clientExtensionResults: {},
      };
    },
  };
  return passkey;
}

/** Stores the software passkey for `userId`, counting from `countsFrom` (now by default). */
export function enrol(
  store: MemoryPasskeyStore,
  userId: string,
  key: SoftwarePasskey,
  overrides: Partial<StoredPasskey> = {},
): StoredPasskey {
  const row: StoredPasskey = {
    id: uuidv7(),
    userId,
    credentialId: key.credentialId,
    publicKey: key.publicKey,
    signCount: 0,
    rpId: RP_ID,
    transports: ["internal"],
    createdAt: new Date(NOW - 60 * 60_000),
    revokedAt: undefined,
    flaggedAt: undefined,
    countsFrom: new Date(NOW - 60 * 60_000),
    cancelledAt: undefined,
    cancelledBy: undefined,
    ...overrides,
  };
  store.passkeys.push(row);
  enrolled.set(row, key);
  return row;
}

const enrolled = new WeakMap<StoredPasskey, SoftwarePasskey>();
/** The software passkey `enrol` stored a row for. */
export const keyFor = (row: StoredPasskey): SoftwarePasskey | undefined => enrolled.get(row);

/** The relying party in tests: the secure pages' exact host and origin (D-081 B2). */
export const RP_ID = "secure.heydovo.test";
export const ORIGIN = `https://${RP_ID}`;
