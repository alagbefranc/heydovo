import { hex } from "../src/lib/bytes";
import { FAKE_WEBHOOK_SECRET } from "./fake-keys";

/** Signs as Stripe does: HMAC-SHA256 over `${t}.${body}` with the endpoint secret. */
export async function sign(body: string, t: number, secret = FAKE_WEBHOOK_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${String(t)}.${body}`),
  );
  return `t=${String(t)},v1=${hex(mac)}`;
}
