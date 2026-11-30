import { z } from "zod";

import { IdempotencyKey } from "../common/primitives";

/**
 * r2-backup (infra/workers/r2-backup, D-061): the platform Worker that copies the R2 `docs` and
 * `evidence` buckets into their backup buckets, and the only one that writes there. It is
 * not a service (no schema, no events), so it is not in the RPC registry. Account erasure and the
 * retention deletes remove backup copies through its two entrypoints, each bound by the one
 * service that owns those originals, which deletes the original first and then calls this.
 */

/** An object key in the original bucket: what the owning service stored. */
export const BackupObjectKey = z
  .string()
  .min(1)
  .max(1024)
  .refine((key) => {
    for (let i = 0; i < key.length; i += 1) {
      const code = key.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  }, "no control characters")
  .meta({ id: "BackupObjectKey" });

export const EraseCopiesInput = z
  .strictObject({
    keys: z.array(BackupObjectKey).min(1).max(100),
    idempotencyKey: IdempotencyKey,
  })
  .meta({ id: "EraseCopiesInput" });
export type EraseCopiesInput = z.infer<typeof EraseCopiesInput>;

export const EraseCopiesOutput = z
  .strictObject({ copiesDeleted: z.int().min(0) })
  .meta({ id: "EraseCopiesOutput" });
export type EraseCopiesOutput = z.infer<typeof EraseCopiesOutput>;

/** The method both entrypoints expose, as the contract lock records it (status as for every contract). */
export const ERASE_COPIES = {
  id: "r2-backup.eraseCopies",
  version: 1,
  status: "draft",
  input: EraseCopiesInput,
  output: EraseCopiesOutput,
} as const;

/** Who binds each entrypoint, and which backup bucket it may erase from. */
export const BACKUP_ENTRYPOINTS = {
  DocsCopiesApi: { boundBy: ["vendor-service"], bucket: "docs", methods: ["eraseCopies"] },
  EvidenceCopiesApi: {
    boundBy: ["reviews-disputes-service"],
    bucket: "evidence",
    methods: ["eraseCopies"],
  },
} as const;
