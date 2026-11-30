import { BACKUP_ENTRYPOINTS, EraseCopiesInput, type EraseCopiesOutput } from "@heydovo/contracts";
import { WorkerEntrypoint } from "cloudflare:workers";

import { eraseCopies, runBatch, sweepErased } from "./copies";
import { createLogger } from "./logger";

/**
 * r2-backup (D-059 option a, D-061, infra/CLAUDE.md "Monitoring and backups"): the backup copy of
 * the `docs` and `evidence` buckets, in batches every ten minutes (a full pass at most once a day),
 * and the two entrypoints through which the services that own those originals erase their copies.
 * The idempotency key of an erase is not stored: an erase is safe to repeat as it is.
 * Each entrypoint reaches only its own backup bucket. No HTTP route serves files: fetch answers
 * only /health. Logs hold counts, never object keys.
 */

export const SCHEDULE = "*/10 * * * *";

export interface BackupEnv {
  DOCS: R2Bucket;
  EVIDENCE: R2Bucket;
  DOCS_BACKUP: R2Bucket;
  EVIDENCE_BACKUP: R2Bucket;
  OPS_KV: KVNamespace;
}

type EntrypointName = keyof typeof BACKUP_ENTRYPOINTS;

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

async function erase(
  name: EntrypointName,
  env: BackupEnv,
  input: unknown,
): Promise<EraseCopiesOutput> {
  // The idempotency key is checked but not logged: it can name a person.
  const { keys } = EraseCopiesInput.parse(input);
  const copiesDeleted = await eraseCopies(backupBucketFor(name, env), keys);
  createLogger({ service: "r2-backup", correlationId: crypto.randomUUID() }).info("copies erased", {
    entrypoint: name,
    keys: keys.length,
    copiesDeleted,
  });
  return { copiesDeleted };
}

/** vendor-service only (BACKUP_ENTRYPOINTS.DocsCopiesApi): vendor document copies. */
export class DocsCopiesApi extends WorkerEntrypoint<BackupEnv> {
  eraseCopies(input: unknown): Promise<EraseCopiesOutput> {
    return erase("DocsCopiesApi", this.env, input);
  }
}

/** reviews-disputes-service only (BACKUP_ENTRYPOINTS.EvidenceCopiesApi): dispute evidence copies. */
export class EvidenceCopiesApi extends WorkerEntrypoint<BackupEnv> {
  eraseCopies(input: unknown): Promise<EraseCopiesOutput> {
    return erase("EvidenceCopiesApi", this.env, input);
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

export default {
  fetch(request: Request): Response {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok", service: "r2-backup" });
    }
    return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: BackupEnv): Promise<void> {
    if (controller.cron !== SCHEDULE) {
      createLogger({ service: "r2-backup", correlationId: crypto.randomUUID() }).warn(
        "unknown schedule",
        { cron: controller.cron },
      );
      return;
    }
    await runScheduled(env, new Date(controller.scheduledTime));
  },
};
