import { z } from "zod";

import { ServiceName } from "../common/services";
import { defineEvents } from "./define";

/**
 * Every service caches settings and flags (KV) and refreshes a key when it changes. The event
 * carries the key only, never the value: the value is read back from the cache.
 */

/** A setting's path in `Settings`, for example "serviceFeeCents" or "linkTtl.setupMin". */
const SettingKey = z
  .string()
  .regex(/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/)
  .max(100);

/** A feature flag key, for example "channel.whatsapp" or "provider.uber_direct". */
const FlagKey = z
  .string()
  .regex(/^[a-z][a-z0-9_.:-]*$/)
  .max(100);

const producers = ["admin-service"] as const;
const consumers = ServiceName.options;

export const adminServiceEvents = defineEvents({
  "settings.changed": {
    producers,
    consumers,
    data: z.object({ key: SettingKey }),
    shape: "documented",
  },
  "flag.changed": {
    producers,
    consumers,
    data: z.object({ key: FlagKey }),
    shape: "documented",
    note: "[CONFIRM] the flag key format; the pattern here is designed.",
  },
});
