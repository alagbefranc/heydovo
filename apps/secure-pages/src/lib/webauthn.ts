/**
 * Passkeys with the browser's own WebAuthn API (D-076, D-093): no library on the page (the
 * server-side library is auth-security's). This turns auth-security's options (base64url) into
 * what `navigator.credentials` takes, and the browser's answer back into the JSON the contract
 * takes. A registration sends the attestation object (attestation `none`: the new public key and
 * its id) and nothing else; the private key never leaves the device.
 */

export function toBase64Url(buffer: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out.buffer;
}

export interface CheckOptions {
  challenge: string;
  timeout: number;
  rpId: string;
  userVerification: "required";
}

export interface RegistrationOptions {
  challenge: string;
  timeout: number;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: readonly { type: "public-key"; alg: number }[];
  attestation: "none";
  authenticatorSelection: { residentKey: "required"; userVerification: "required" };
}

/** Discoverable passkeys only: the options name no credential (D-093). */
export function requestOptions(o: CheckOptions): PublicKeyCredentialRequestOptions {
  return {
    challenge: fromBase64Url(o.challenge),
    timeout: o.timeout,
    rpId: o.rpId,
    userVerification: o.userVerification,
  };
}

export function creationOptions(o: RegistrationOptions): PublicKeyCredentialCreationOptions {
  return {
    challenge: fromBase64Url(o.challenge),
    timeout: o.timeout,
    rp: o.rp,
    user: { id: fromBase64Url(o.user.id), name: o.user.name, displayName: o.user.displayName },
    pubKeyCredParams: o.pubKeyCredParams.map((p) => ({ type: p.type, alg: p.alg })),
    attestation: o.attestation,
    authenticatorSelection: o.authenticatorSelection,
  };
}

/** The parts of a `PublicKeyCredential` this file reads (so tests can pass a plain object). */
interface CredentialLike<R> {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment: string | null;
  getClientExtensionResults(): object;
  response: R;
}

const TRANSPORTS = new Set(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);

function base(c: CredentialLike<unknown>) {
  const attachment = c.authenticatorAttachment;
  return {
    id: c.id,
    rawId: toBase64Url(c.rawId),
    type: "public-key" as const,
    // Extension results are not sent: auth-security asks for none.
    clientExtensionResults: {},
    ...(attachment === "platform" || attachment === "cross-platform"
      ? { authenticatorAttachment: attachment }
      : {}),
  };
}

export function assertionToJson(
  c: CredentialLike<{
    clientDataJSON: ArrayBuffer;
    authenticatorData: ArrayBuffer;
    signature: ArrayBuffer;
    userHandle: ArrayBuffer | null;
  }>,
) {
  const r = c.response;
  return {
    ...base(c),
    response: {
      clientDataJSON: toBase64Url(r.clientDataJSON),
      authenticatorData: toBase64Url(r.authenticatorData),
      signature: toBase64Url(r.signature),
      ...(r.userHandle === null ? {} : { userHandle: toBase64Url(r.userHandle) }),
    },
  };
}

export function attestationToJson(
  c: CredentialLike<{
    clientDataJSON: ArrayBuffer;
    attestationObject: ArrayBuffer;
    getTransports?: () => string[];
  }>,
) {
  const r = c.response;
  const transports = (r.getTransports?.() ?? []).filter((t) => TRANSPORTS.has(t)).slice(0, 7);
  return {
    ...base(c),
    response: {
      clientDataJSON: toBase64Url(r.clientDataJSON),
      attestationObject: toBase64Url(r.attestationObject),
      transports,
    },
  };
}

/** Whether this browser can use a passkey at all (the page offers one only then). */
export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";
}
