import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ALL_METHODS,
  atMcpDoor,
  AUTH_MCP_ENTRYPOINT,
  ClientName,
  defineMethods,
  DELIVERY_MCP_ENTRYPOINT,
  EVENTS,
  inputFields,
  MCP_DOORS,
  type MethodDef,
  NOTIFICATION_MCP_ENTRYPOINT,
  ORDER_BOOKING_MCP_ENTRYPOINT,
  orderBookingMcpMethods,
  RPC,
  TEMPLATE_TODO,
  TEMPLATES,
  USER_MCP_ENTRYPOINT,
  userServiceMcpMethods,
  VENDOR_MCP_ENTRYPOINT,
} from "../src";
import { id, MCP_DOOR_FIXTURES, RPC_FIXTURES, sample } from "./fixtures";
import { schemaVocabulary } from "./support/describe-schema";

/**
 * The contract of the Meta Muse connector (docs/ALGORITHMS.md §24; the owner's decision of
 * 2026-12-23): a customer links Muse with their PIN on our own page, and Muse can only change or
 * cancel that customer's own orders. No PIN, code or link ever reaches Meta.
 */

const CONNECTOR = "mcp-connector-service";
const auth = RPC["auth-security-service"];
const orders = RPC["order-booking-service"];
const users = RPC["user-service"];
const vendors = RPC["vendor-service"];
const delivery = RPC["delivery-service"];
const notification = RPC["notification-service"];

const CLIENT = id(41);
const SECRET = "C".repeat(43);
const LINK = `https://heydovo.com/l/${"A".repeat(43)}`;

const doors = Object.entries(MCP_DOORS).flatMap(([service, methods]) =>
  Object.values(methods as Record<string, MethodDef>).map((def) => [service, def] as const),
);
const without = (value: unknown, field: string): unknown =>
  Object.fromEntries(Object.entries(value as object).filter(([key]) => key !== field));

describe("the connector's own shapes (MCP_DOORS)", () => {
  it.each(doors)(
    "%s: the example of every door method passes or fails as it says",
    (service, def) => {
      const examples = MCP_DOOR_FIXTURES[service]?.[def.name];
      expect(examples, `no fixtures for ${def.id}`).toBeDefined();
      for (const [schema, set] of [
        [def.input, examples?.input],
        [def.output, examples?.output],
      ] as const) {
        expect(set?.valid.length).toBeGreaterThan(0);
        expect(set?.invalid.length).toBeGreaterThan(0);
        for (const example of set?.valid ?? [])
          expect(schema.safeParse(example).error?.issues, def.id).toBeUndefined();
        for (const example of set?.invalid ?? [])
          expect(schema.safeParse(example).success, `${def.id}: ${JSON.stringify(example)}`).toBe(
            false,
          );
      }
    },
  );

  it.each(doors)(
    "%s: a call without `userId`, or with an unknown field, is refused",
    (service, def) => {
      expect(inputFields(def), def.id).toContain("userId");
      for (const example of MCP_DOOR_FIXTURES[service]?.[def.name]?.input.valid ?? []) {
        expect(def.input.safeParse(without(example, "userId")).success, def.id).toBe(false);
        expect(def.input.safeParse({ ...(example as object), userId: "me" }).success).toBe(false);
        expect(def.input.safeParse({ ...(example as object), extra: 1 }).success, def.id).toBe(
          false,
        );
      }
    },
  );

  it.each(doors)(
    "%s: narrows a method of the registry, for the connector alone",
    (service, def) => {
      const plain = (RPC as Record<string, Record<string, MethodDef>>)[service]?.[def.name];
      expect(plain, def.id).toBeDefined();
      expect(def.id).toBe(plain?.id);
      expect(def.kind).toBe(plain?.kind);
      expect(def.idempotency).toBe(plain?.idempotency);
      expect([def.version, def.status, def.deprecated]).toEqual([
        plain?.version,
        plain?.status,
        plain?.deprecated,
      ]);
      expect(def.callers).toEqual([CONNECTOR]);
      expect(def.web).toBeUndefined();
      // The connector can reach the method only through its own shape.
      expect(plain?.callers, `${def.id}: the plain shape`).not.toContain(CONNECTOR);
      // Every error of the plain method can still happen, and a secret stays marked as one.
      expect(def.errors).toEqual(expect.arrayContaining([...(plain?.errors ?? [])]));
      expect(def.sensitive).toEqual(plain?.sensitive);
      expect(def.sensitiveOutput).toEqual(plain?.sensitiveOutput);
    },
  );

  it("keeps the method's version, status and deprecation", () => {
    const { plain } = defineMethods("order-booking-service", {
      plain: {
        kind: "read",
        callers: ["agent-orchestrator"],
        input: z.strictObject({ userId: z.string() }),
        output: z.object({ ok: z.literal(true) }),
        errors: [],
        shape: "designed",
        version: 2,
        status: "stable",
        deprecated: { since: "2026-12-23", use: "other" },
      },
    });
    const { door } = defineMethods("order-booking-service", { door: atMcpDoor(plain) });
    expect(door).toMatchObject({
      version: 2,
      status: "stable",
      deprecated: { since: "2026-12-23", use: "other" },
    });
    // And none is invented where the plain method has none.
    expect(orderBookingMcpMethods.cancel.deprecated).toBeUndefined();
  });

  it("has fixtures only for methods that exist", () => {
    for (const [service, methods] of Object.entries(MCP_DOOR_FIXTURES))
      for (const name of Object.keys(methods))
        expect(doors.some(([s, def]) => s === service && def.name === name)).toBe(true);
  });
});

describe("order-booking's door (McpApi)", () => {
  it("holds the tools' methods and nothing else", () => {
    expect(ORDER_BOOKING_MCP_ENTRYPOINT.name).toBe("McpApi");
    expect(ORDER_BOOKING_MCP_ENTRYPOINT.boundBy).toEqual([CONNECTOR]);
    expect(Object.keys(orderBookingMcpMethods).sort()).toEqual(
      [...ORDER_BOOKING_MCP_ENTRYPOINT.methods].sort(),
    );
    expect([...ORDER_BOOKING_MCP_ENTRYPOINT.methods].sort()).toEqual([
      "cancel",
      "createBookingDraft",
      "createDraft",
      "getStatus",
      "requestBookingConfirmation",
      "requestConfirmation",
      "switchFulfilment",
      "updateDraft",
    ]);
  });

  it("no plain order-booking method lists the connector as a caller", () => {
    for (const def of Object.values<MethodDef>(orders))
      expect(def.callers, def.id).not.toContain(CONNECTOR);
  });

  it("every write requires the linked client too; NOT_FOUND is declared wherever an order is named", () => {
    for (const def of Object.values<MethodDef>(orderBookingMcpMethods)) {
      const [example] = MCP_DOOR_FIXTURES["order-booking-service"]?.[def.name]?.input.valid ?? [];
      if (def.kind === "write") {
        expect(def.input.safeParse(without(example, "clientId")).success, def.id).toBe(false);
      } else {
        expect(inputFields(def), def.id).not.toContain("clientId");
      }
      if (!def.name.startsWith("create")) expect(def.errors, def.id).toContain("NOT_FOUND");
    }
  });

  it("a cancel without its customer and client does not compile", () => {
    const call = {
      refId: sample.orderId,
      by: "user" as const,
      reason: "Changed my mind",
      confirm: true,
      idempotencyKey: sample.idempotencyKey,
    };
    // @ts-expect-error the connector's cancel needs userId and clientId
    const refused: z.input<typeof orderBookingMcpMethods.cancel.input> = call;
    expect(orderBookingMcpMethods.cancel.input.safeParse(refused).success).toBe(false);
    const allowed: z.input<typeof orderBookingMcpMethods.cancel.input> = {
      ...call,
      userId: sample.userId,
      clientId: CLIENT,
    };
    expect(orderBookingMcpMethods.cancel.input.safeParse(allowed).success).toBe(true);
  });

  it("cancel takes `by: user` and no other", () => {
    const [example] = MCP_DOOR_FIXTURES["order-booking-service"]?.["cancel"]?.input.valid ?? [];
    for (const by of ["vendor", "staff", "system"])
      expect(
        orderBookingMcpMethods.cancel.input.safeParse({ ...(example as object), by }).success,
      ).toBe(false);
  });

  it("createBookingDraft has no `photoKeys` and getStatus no `courierTrackingUrl`", () => {
    expect(inputFields(orderBookingMcpMethods.createBookingDraft)).not.toContain("photoKeys");
    expect(Object.keys(orderBookingMcpMethods.getStatus.output.shape)).not.toContain(
      "courierTrackingUrl",
    );
    expect(Object.keys(orders.getStatus.output.shape)).toContain("courierTrackingUrl");
  });

  /**
   * Every field of the eight answers, nested ones too. The list is written out on purpose: a field
   * added to a plain answer reaches Muse only once someone has added it here.
   */
  const TOTALS = [
    "deliveryFeeCents",
    "feesTaxCents",
    "itemsSubtotalCents",
    "itemsTaxCents",
    "serviceFeeCents",
    "taxCents",
    "totalCents",
  ];
  const LINES = ["lines", "name", "productId", "qty", "unitPriceCents"];
  const PLAN = ["linkCents", "paymentPlan", "walletCents"];
  const DRAFT = [
    ...["draftId", "ref", "status", "vendorId", "vendorName", "fulfilment", "etaAt", "totals"],
    ...["summaryExpiresAt", "summaryHash"],
    ...LINES,
    ...PLAN,
    ...TOTALS,
  ];
  const CONFIRMED = ["status", "expiresAt", "pinLinkUrl", "payLinkUrl", ...PLAN];
  const ANSWERS: Record<(typeof ORDER_BOOKING_MCP_ENTRYPOINT.methods)[number], string[]> = {
    createDraft: DRAFT,
    updateDraft: DRAFT,
    switchFulfilment: DRAFT,
    requestConfirmation: CONFIRMED,
    createBookingDraft: [
      ...["draftId", "ref", "status", "vendorId", "vendorName", "serviceName", "totals"],
      ...["slotStart", "slotEnd", "emergency", "calloutFeeCents"],
      ...["summaryExpiresAt", "summaryHash"],
      ...PLAN,
      ...TOTALS,
    ],
    requestBookingConfirmation: CONFIRMED,
    getStatus: [
      ...["refType", "refId", "ref", "status", "vendorName", "fulfilment", "etaAt", "totals"],
      ...["timeline", "at", "booking", "serviceName", "slotStart", "slotEnd", "emergency"],
      ...["calloutFeeCents", "setOffAt", "arrivedAt", "finalQuote", "approvedCents"],
      ...["state", "revision"],
      ...LINES,
      ...TOTALS,
    ],
    cancel: ["cancelled", "refundCents", "keptCents", "cancelUrl"],
  };
  it.each(Object.entries(ANSWERS))(
    "%s answers exactly the fields listed for it",
    (name, fields) => {
      const def: MethodDef = orderBookingMcpMethods[name as keyof typeof orderBookingMcpMethods];
      expect([...schemaVocabulary(def.output).fields].sort()).toEqual([...fields].sort());
    },
  );

  it("a draft that names the saved card loses it at the door", () => {
    const savedCard = { brand: "Visa", last4: "4242" };
    for (const name of [
      "createDraft",
      "updateDraft",
      "switchFulfilment",
      "createBookingDraft",
    ] as const) {
      const [draft] = RPC_FIXTURES["order-booking-service"]?.[name]?.output.valid ?? [];
      const plain: MethodDef = orders[name];
      const door: MethodDef = orderBookingMcpMethods[name];
      const answer = { ...(draft as object), savedCard };
      expect(plain.output.parse(answer), name).toHaveProperty("savedCard");
      expect(door.output.parse(answer), name).not.toHaveProperty("savedCard");
    }
  });

  it("the plain methods keep the agent as a caller, take its calls and gain no `clientId`", () => {
    // The agent's calls, exactly as it sends them today: no owner and no client on them.
    for (const name of ORDER_BOOKING_MCP_ENTRYPOINT.methods) {
      const def: MethodDef = orders[name];
      expect(def.callers, def.id).toContain("agent-orchestrator");
      expect(inputFields(def), def.id).not.toContain("clientId");
      for (const example of RPC_FIXTURES["order-booking-service"]?.[name]?.input.valid ?? [])
        expect(def.input.safeParse(example).success, def.id).toBe(true);
    }
    expect(inputFields(orders.cancel)).toEqual([
      "refId",
      "by",
      "reason",
      "confirm",
      "idempotencyKey",
      // Staff's alone (D-241): refused from the agent, and no field of Meta Muse's shape.
      "cause",
    ]);
  });
});

describe("linking (auth-security's McpApi)", () => {
  it("lists the four link methods and the exposure check, none with a PIN, code or link token in its input", () => {
    expect(AUTH_MCP_ENTRYPOINT).toEqual({
      name: "McpApi",
      boundBy: [CONNECTOR],
      methods: [
        "startClientLink",
        "redeemClientLink",
        "getClientAccess",
        "endClientLink",
        "checkSecretExposure",
      ],
    });
    for (const name of AUTH_MCP_ENTRYPOINT.methods) {
      const def: MethodDef = auth[name];
      expect(def.callers, name).toContain(CONNECTOR);
      expect(def.web, name).toBeUndefined();
      const { named } = schemaVocabulary(def.input);
      for (const secret of ["Pin", "OtpCode", "LinkToken"]) expect(named.has(secret)).toBe(false);
    }
    for (const name of AUTH_MCP_ENTRYPOINT.methods.slice(0, 4))
      expect(auth[name].callers, name).toEqual([CONNECTOR]);
  });

  it("startClientLink declares no refusal and no field that would tell a number has an account", () => {
    expect(auth.startClientLink.errors).toEqual(["RATE_LIMITED"]);
    expect(Object.keys(auth.startClientLink.output.shape).sort()).toEqual(["expiresAt", "url"]);
    expect(auth.startClientLink.sensitiveOutput).toEqual(["url"]);
    expect(auth.startClientLink.note).toMatch(/whether or not/);
  });

  it("startClientLink refuses a client name with a web address, a phone number or a hidden character, or over 60", () => {
    const [good] = RPC_FIXTURES["auth-security-service"]?.["startClientLink"]?.input.valid ?? [];
    for (const clientName of [
      "Muse evil.ca",
      "Call 416-555-0100",
      "x".repeat(61),
      " ",
      "Muse\u202e",
    ])
      expect(
        auth.startClientLink.input.safeParse({ ...(good as object), clientName }).success,
        clientName,
      ).toBe(false);
  });

  it("redeemClientLink requires the browser's hash, marks the result secret and declares one refusal", () => {
    const def = auth.redeemClientLink;
    expect(def.idempotency).toBe("token");
    expect(def.sensitive).toEqual(["result"]);
    expect(def.errors).toEqual(["LINK_INVALID"]);
    expect(def.input.safeParse({ result: SECRET }).success).toBe(false);
    expect(def.note).toMatch(/60 seconds/);
  });

  it("verifyPin gives a result only with its expiry, and still answers a plain ok", () => {
    const def = auth.verifyPin;
    expect(def.output.safeParse({ ok: true }).success).toBe(true);
    expect(
      def.output.safeParse({
        ok: true,
        clientLinkResult: SECRET,
        clientLinkExpiresAt: sample.later,
      }).success,
    ).toBe(true);
    expect(def.output.safeParse({ ok: true, clientLinkResult: SECRET }).success).toBe(false);
    expect(def.output.safeParse({ ok: true, clientLinkExpiresAt: sample.later }).success).toBe(
      false,
    );
    expect(def.sensitiveOutput).toEqual(["clientLinkResult"]);
    expect(def.note).toMatch(/`clientLinkResult`.*`muse_link` only/);
    // What the page sends is what it always sent.
    expect(inputFields(def)).toEqual(["token", "pin", "savedCardId", "pointsUsed"]);
  });

  it("resolveLink may answer `clientLink` on a muse_link only, and the page may see it", () => {
    const [view] = RPC_FIXTURES["auth-security-service"]?.["resolveLink"]?.output.valid ?? [];
    const clientLink = { clientName: "Meta Muse", scopes: ["read", "order"] };
    const parse = (extra: object) =>
      auth.resolveLink.output.safeParse({ ...(view as object), ...extra }).success;
    expect(parse({ purpose: "muse_link", clientLink })).toBe(true);
    expect(parse({ purpose: "muse_link" })).toBe(true);
    expect(parse({ purpose: "pin_approve", clientLink })).toBe(false);
    expect(auth.resolveLink.web?.pageOutput).toContain("clientLink");
  });

  it("resolveLink says what `userId` holds for a number with no account", () => {
    expect(auth.resolveLink.note).toMatch(/no account.*`userId`.*belongs to nobody/);
  });

  it("getClientAccess has scopes only while linked, and no field that says why it is paused", () => {
    const { output, errors } = auth.getClientAccess;
    expect(output.safeParse({ state: "linked", scopes: ["read"] }).success).toBe(true);
    expect(output.safeParse({ state: "linked" }).success).toBe(false);
    for (const state of ["paused", "ended"]) {
      expect(output.safeParse({ state }).success).toBe(true);
      expect(output.safeParse({ state, scopes: ["read"] }).success).toBe(false);
    }
    expect(Object.keys(output.shape).sort()).toEqual(["scopes", "state"]);
    expect(errors).toEqual([]);
  });

  it("`clientId` is optional on a pin_approve link and the allowance, and refused on another link", () => {
    const link = {
      userId: sample.userId,
      refType: "order",
      refId: sample.orderId,
      amountCents: 3564,
      summaryHash: sample.summaryHash,
      idempotencyKey: sample.idempotencyKey,
    };
    const create = auth.createSecureLink.input;
    expect(create.safeParse({ ...link, purpose: "pin_approve" }).success).toBe(true);
    expect(create.safeParse({ ...link, purpose: "pin_approve", clientId: CLIENT }).success).toBe(
      true,
    );
    expect(create.safeParse({ ...link, purpose: "track", clientId: CLIENT }).success).toBe(false);
    // Refused by the service until it is counted, and the contract says so.
    expect(auth.createSecureLink.note).toMatch(/`clientId`.*UNAVAILABLE/);
    expect(auth.createSecureLink.note).not.toMatch(/accepted and not used/);
    const allowance = auth.getSpendAllowance.input;
    expect(allowance.safeParse({ userId: sample.userId }).success).toBe(true);
    expect(allowance.safeParse({ userId: sample.userId, clientId: CLIENT }).success).toBe(true);
    expect(allowance.safeParse({ clientId: CLIENT }).success).toBe(false);
  });
});

describe("what the connector may see of a customer (user-service's McpApi)", () => {
  it("lists the address and name methods only, each with a shape of its own", () => {
    expect(USER_MCP_ENTRYPOINT.name).toBe("McpApi");
    expect(USER_MCP_ENTRYPOINT.boundBy).toEqual([CONNECTOR]);
    expect(Object.keys(userServiceMcpMethods).sort()).toEqual(
      [...USER_MCP_ENTRYPOINT.methods].sort(),
    );
    for (const def of Object.values<MethodDef>(users))
      expect(def.callers, def.id).not.toContain(CONNECTOR);
  });

  it("a saved address is its label, street and city: no unit, postal code, phone or notes", () => {
    const item = userServiceMcpMethods.listAddresses.output.shape.items.element;
    expect(Object.keys(item.shape).sort()).toEqual([
      "addressId",
      "city",
      "isDefault",
      "label",
      "street",
    ]);
    expect(Object.keys(userServiceMcpMethods.addAddress.output.shape).sort()).toEqual(
      Object.keys(item.shape).sort(),
    );
  });

  it("no answer carries a phone number, access notes or the profile", () => {
    for (const def of Object.values<MethodDef>(userServiceMcpMethods)) {
      const { fields, named } = schemaVocabulary(def.output);
      for (const field of ["phoneE164", "notes", "line2", "firstName"])
        expect(fields.has(field), `${def.id}: ${field}`).toBe(false);
      for (const type of ["E164", "UserProfile", "SavedAddress", "Address"])
        expect(named.has(type), `${def.id}: ${type}`).toBe(false);
    }
  });

  it("addAddress cannot make an address the default", () => {
    const def = userServiceMcpMethods.addAddress;
    expect(inputFields(def)).not.toContain("makeDefault");
    const [example] = MCP_DOOR_FIXTURES["user-service"]?.["addAddress"]?.input.valid ?? [];
    for (const makeDefault of [true, false])
      expect(def.input.safeParse({ ...(example as object), makeDefault }).success).toBe(false);
    expect(inputFields(users.addAddress)).toContain("makeDefault");
    expect(USER_MCP_ENTRYPOINT.methods).not.toContain("setDefaultAddress");
  });

  it("updateProfile declares CONFLICT for a customer who already has a first name", () => {
    const def = userServiceMcpMethods.updateProfile;
    expect(def.errors).toEqual([...users.updateProfile.errors, "CONFLICT"]);
    expect(def.note).toMatch(/CONFLICT/);
  });

  it("updateProfile takes the first name and no other part of the profile", () => {
    expect(inputFields(userServiceMcpMethods.updateProfile).sort()).toEqual([
      "firstName",
      "idempotencyKey",
      "userId",
    ]);
  });
});

describe("the shop's place, the courier's price and the text", () => {
  it("vendor-service lists the connector on the pickup place and the open slots only", () => {
    expect(VENDOR_MCP_ENTRYPOINT).toEqual({
      name: "McpApi",
      boundBy: [CONNECTOR],
      methods: ["getPickupLocation", "getAvailability"],
    });
    const reached = Object.values<MethodDef>(vendors).filter((d) => d.callers.includes(CONNECTOR));
    expect(reached.map((def) => def.name).sort()).toEqual(["getAvailability", "getPickupLocation"]);
    for (const def of reached) expect(def.kind).toBe("read");
  });

  it("delivery-service lists the connector on `quote` only: not on `book`, `cancel` or `get`", () => {
    expect(DELIVERY_MCP_ENTRYPOINT).toEqual({
      name: "McpApi",
      boundBy: [CONNECTOR],
      methods: ["quote"],
    });
    const reached = Object.values<MethodDef>(delivery).filter((d) => d.callers.includes(CONNECTOR));
    expect(reached.map((def) => def.name)).toEqual(["quote"]);
  });

  it("sendClientLink takes no phone, and no address but one of our own link pages", () => {
    expect(NOTIFICATION_MCP_ENTRYPOINT).toEqual({
      name: "McpApi",
      boundBy: [CONNECTOR],
      methods: ["sendClientLink"],
    });
    const def = notification.sendClientLink;
    expect(def.callers).toEqual([CONNECTOR]);
    expect(def.sensitive).toEqual(["url"]);
    const { fields, named } = schemaVocabulary(def.input);
    expect(named.has("E164")).toBe(false);
    expect(fields.has("phoneE164")).toBe(false);
    const [good] = RPC_FIXTURES["notification-service"]?.["sendClientLink"]?.input.valid ?? [];
    const send = (url: string) => def.input.safeParse({ ...(good as object), url }).success;
    expect(send(LINK)).toBe(true);
    expect(send(LINK.replace("heydovo.com", "staging.heydovo.com"))).toBe(true);
    for (const url of [
      LINK.replace("https", "http"),
      LINK.replace("heydovo.com", "heydovo.com.evil.example"),
      LINK.replace("heydovo.com", "evil.example"),
      LINK.replace("https://", "https://heydovo.com@evil.example/"),
      LINK.replace("/l/", "/start/"),
      `${LINK}?next=https://evil.example`,
      `${LINK}#x`,
      `${LINK}\n`,
      "https://checkout.stripe.com/c/pay/cs_test_1",
    ])
      expect(send(url), url).toBe(false);
  });

  it("sendClientLink answers two digits of the phone at most", () => {
    const { output } = notification.sendClientLink;
    expect(Object.keys(output.shape).sort()).toEqual(["phoneLast2", "sent"]);
    expect(output.safeParse({ sent: true, phoneLast2: "67" }).success).toBe(true);
    for (const phoneLast2 of ["4167", "7", "+1", sample.phone])
      expect(output.safeParse({ sent: true, phoneLast2 }).success).toBe(false);
  });
});

describe("everything the connector can reach", () => {
  // What a Meta-facing Worker holds in its hands. A link it may hold is one it has texted, never
  // answered with: each is marked, so its log and its reply can drop it by name.
  const reached: MethodDef[] = [
    ...ALL_METHODS.filter((def) => def.callers.includes(CONNECTOR)),
    ...doors.map(([, def]) => def),
  ];

  it("has no PIN, texted code, approval or pickup code in an input or an output", () => {
    for (const def of reached)
      for (const schema of [def.input, def.output]) {
        const { named } = schemaVocabulary(schema);
        for (const secret of ["Pin", "OtpCode", "ApprovalId", "PickupCode", "ActionCode"])
          expect(named.has(secret), `${def.id}: ${secret}`).toBe(false);
      }
  });

  it("marks every `…url` field of an output as sensitive", () => {
    // The wallet's retired methods (D-156) always refuse, and no Muse tool uses them.
    for (const def of reached.filter((d) => d.deprecated === undefined)) {
      const { fields } = schemaVocabulary(def.output);
      for (const field of fields)
        if (/url$/i.test(field))
          expect(def.sensitiveOutput, `${def.id}: ${field}`).toContain(field);
    }
  });

  it("no new consumer waits on the connector's inbox, which no Worker consumes yet", () => {
    // A publisher sends an event only once every consumer has a queue bound, so a consumer without
    // one would hold the event back for everybody. These two named it before this contract; the
    // third, `user.closed`, comes back when the connector is built (D-241, test/events.test.ts).
    const waiting = Object.values(EVENTS)
      .filter((def) => (def.consumers as readonly string[]).includes(CONNECTOR))
      .map((def) => def.type);
    expect(waiting.sort()).toEqual(["flag.changed", "settings.changed"]);
  });

  it("client.linked and client.unlinked have no field named like a secret, and one producer", () => {
    for (const type of ["client.linked", "client.unlinked"] as const) {
      expect(EVENTS[type].producers).toEqual([CONNECTOR]);
      const { fields } = schemaVocabulary(EVENTS[type].data);
      for (const field of fields) expect(field, type).not.toMatch(/token|result|url|secret|phone/i);
    }
  });
});

describe("muse.unlinked", () => {
  it("is written, and off the list of templates to write", () => {
    expect(TEMPLATES["muse.unlinked"].audience).toBe("customer");
    expect(TEMPLATE_TODO.map((todo) => todo.key)).not.toContain("muse.unlinked");
  });

  it("refuses a name that ClientName refuses", () => {
    const { vars } = TEMPLATES["muse.unlinked"];
    expect(vars.safeParse({ clientName: "Meta Muse" }).success).toBe(true);
    for (const clientName of ["Muse evil.ca", "Call 416-555-0100", "x".repeat(61), "Muse\u202e"]) {
      expect(ClientName.safeParse(clientName).success, clientName).toBe(false);
      expect(vars.safeParse({ clientName }).success, clientName).toBe(false);
    }
  });

  it("says in both languages what stopped, and gives no link and no word to type", () => {
    const { text } = TEMPLATES["muse.unlinked"];
    const vars = { clientName: "Meta Muse" };
    expect(text.en(vars)).toMatch(/^Meta Muse is no longer linked/);
    expect(text.fr(vars)).toMatch(/^Meta Muse n'est plus lié/);
    for (const said of [text.en(vars), text.fr(vars)]) {
      expect(said).not.toMatch(/https?:|UNLINK|wallet|portefeuille/i);
    }
  });
});
