import { ALL_METHODS, webInput } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  assertionToJson,
  attestationToJson,
  fromBase64Url,
  requestOptions,
  creationOptions,
  toBase64Url,
} from "../src/lib/webauthn";
import { must } from "./helpers";

const bytes = (...b: number[]) => new Uint8Array(b).buffer;
const def = (method: string) =>
  must(ALL_METHODS.find((m) => m.id === `auth-security-service.${method}`));

describe("base64url", () => {
  it("round-trips bytes without padding", () => {
    const b = bytes(0xfb, 0xff, 0x01, 0x00);
    const s = toBase64Url(b);
    expect(s).toBe("-_8BAA");
    expect([...new Uint8Array(fromBase64Url(s))]).toEqual([0xfb, 0xff, 0x01, 0x00]);
  });
});

describe("options", () => {
  it("turns the check's options into the browser's request options, naming no passkey", () => {
    const o = requestOptions({
      challenge: "AQID",
      timeout: 60000,
      rpId: "heydovo.com",
      userVerification: "required",
    });
    expect([...new Uint8Array(o.challenge as ArrayBuffer)]).toEqual([1, 2, 3]);
    expect(o.rpId).toBe("heydovo.com");
    expect(o.userVerification).toBe("required");
    expect(o.allowCredentials).toBeUndefined();
  });

  it("turns the registration options into create options with a discoverable credential", () => {
    const o = creationOptions({
      challenge: "AQID",
      timeout: 60000,
      rp: { id: "heydovo.com", name: "Hey Dovo" },
      user: { id: "BAUG", name: "BAUG", displayName: "Hey Dovo" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    expect([...new Uint8Array(o.user.id as ArrayBuffer)]).toEqual([4, 5, 6]);
    expect(o.attestation).toBe("none");
    expect(o.authenticatorSelection?.residentKey).toBe("required");
  });
});

describe("serialising the browser's answer (contract test)", () => {
  it("an assertion matches finishPasskeyCheck's input", () => {
    const json = assertionToJson({
      id: "AQID",
      rawId: bytes(1, 2, 3),
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: bytes(1),
        authenticatorData: bytes(2),
        signature: bytes(3),
        userHandle: bytes(4),
      },
    });
    expect(webInput(def("finishPasskeyCheck")).safeParse({ response: json }).success).toBe(true);
  });

  it("an attestation matches finishPasskeyRegistration's input and carries no private material", () => {
    const json = attestationToJson({
      id: "AQID",
      rawId: bytes(1, 2, 3),
      type: "public-key",
      authenticatorAttachment: null,
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: bytes(1),
        attestationObject: bytes(2),
        getTransports: () => ["internal", "hybrid", "unknown-transport"],
      },
    });
    expect(Object.keys(json.response).sort()).toEqual([
      "attestationObject",
      "clientDataJSON",
      "transports",
    ]);
    expect(json.response.transports).toEqual(["internal", "hybrid"]);
    expect(webInput(def("finishPasskeyRegistration")).safeParse({ response: json }).success).toBe(
      true,
    );
  });
});
