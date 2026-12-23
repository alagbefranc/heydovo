import { EraseCopiesInput, type EraseCopiesOutput } from "@heydovo/contracts";
import { WorkerEntrypoint } from "cloudflare:workers";

import { eraseCopies } from "./copies";
import { createLogger } from "./logger";
import {
  backupBucketFor,
  type BackupEnv,
  type EntrypointName,
  runScheduled,
  SCHEDULE,
} from "./run";

/**
 * r2-backup (D-059 option a, D-061, infra/CLAUDE.md "Monitoring and backups"): the backup copy of
 * the `docs` and `evidence` buckets, in batches every ten minutes (a full pass at most once a day),
 * and the two entrypoints through which the services that own those originals erase their copies.
 * The idempotency key of an erase is not stored: an erase is safe to repeat as it is.
 * Each entrypoint reaches only its own backup bucket. No HTTP route serves files: fetch answers
 * only /health. Logs hold counts, never object keys.
 *
 * This entry module exports its handlers and entrypoints only (a test checks): local workerd takes
 * an export for an entrypoint and refused to start on a string. The rest is in run.ts.
 */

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
