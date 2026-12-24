import { BACKUP_ENTRYPOINTS } from "@heydovo/contracts";

import { runBatch, sweepErased } from "./copies";
import { createLogger } from "./logger";

/** The scheduled run and what the entry module (index.ts) needs beside its handlers. */

/** Keep equal to wrangler.jsonc's `triggers` (a test checks). */
export const SCHEDULE = "*/10 * * * *";

export interface BackupEnv {
  DOCS: R2Bucket;
  EVIDENCE: R2Bucket;
  DOCS_BACKUP: R2Bucket;
  EVIDENCE_BACKUP: R2Bucket;
  OPS_KV: KVNamespace;
}

export type EntrypointName = keyof typeof BACKUP_ENTRYPOINTS;

/** The one backup bucket each entrypoint may erase from (BACKUP_ENTRYPOINTS[name].bucket). */
export function backupBucketFor(name: EntrypointName, env: BackupEnv): R2Bucket {
  const bucket = BACKUP_ENTRYPOINTS[name].bucket;
  switch (bucket) {
    case "docs":
      return env.DOCS_BACKUP;
    case "evidence":
      return env.EVIDENCE_BACKUP;
    default: {
      // A new entrypoint must name its bucket here; the compiler refuses one that does not.
      const unknown: never = bucket;
      throw new Error(`no backup bucket for ${String(unknown)}`);
    }
  }
}

/** One scheduled run: sweep erased keys, then a batch of each kind. One kind failing never stops the other. */
export async function runScheduled(env: BackupEnv, now: Date): Promise<void> {
  const log = createLogger({ service: "r2-backup", correlationId: crypto.randomUUID() });
  for (const [kind, source, backup] of [
    ["docs", env.DOCS, env.DOCS_BACKUP],
    ["evidence", env.EVIDENCE, env.EVIDENCE_BACKUP],
  ] as const) {
    try {
      const swept = await sweepErased(backup, now);
      const result = await runBatch(kind, source, backup, env.OPS_KV, now);
      log.info("backup run", { bucket: kind, swept, ...result });
    } catch (error) {
      // The pass state is untouched, so the next run retries; ops-monitor reports a stalled pass.
      log.error("backup run failed", {
        bucket: kind,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}
