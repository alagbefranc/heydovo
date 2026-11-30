/**
 * The backup copy and the erasure of copies (D-059 option a, D-061), written against the small
 * part of R2 and KV they use so tests can drive them with in-memory fakes as well as real R2.
 *
 * Layout of a backup bucket (<h> is the SHA-256 of the original's key, in hex):
 *   copies/<h>/<etag>   one copy per version of an original (a later overwrite of the original never
 *                       replaces a good copy); the original key is in its `backup-of` metadata;
 *                       expires at the retention period by the bucket's lifecycle rule
 *   erased/<h>          a tombstone: this key was erased, so no copy of it may exist. Every run
 *                       deletes copies under tombstones written in the last SWEEP_WINDOW_MS, so a
 *                       run cut off mid-copy leaves nothing past the next run; tombstones expire
 *                       after a week (lifecycle)
 * Hashing keeps every key short whatever the original's length, gives each key its own prefix, and
 * keeps object names out of tombstones.
 *
 * The copy works in batches: each run handles up to BATCH objects from where the last one stopped
 * (a cursor in the state store), and a new full pass starts at most once every PASS_GAP_MS. At a
 * run every ten minutes that is about 8,600 objects per bucket per day: a bucket larger than about
 * 17,000 objects needs a bigger batch or more runs, and the monitor's two-day alert says so. A
 * failing object is counted and skipped, never stops the run; a cursor R2 no longer accepts
 * restarts the pass. Each pass's result goes to the state store, where ops-monitor reads it.
 * A run stays well inside a Worker invocation's operation limits: at most about 5 operations per
 * object, plus one listing per thousand tombstones and one per recent tombstone.
 *
 * The originals are only ever listed and read: there is no code path that writes to or deletes from
 * a source bucket.
 */

export const BATCH = 60;
export const PASS_GAP_MS = 20 * 3_600_000;
/** Longer than any run lasts, so a copy left by a run cut off mid-copy is always swept. */
export const SWEEP_WINDOW_MS = 2 * 3_600_000;
/** R2's limit on an object's custom metadata. */
const METADATA_LIMIT = 2048;

export interface SourceBucket {
  list(options: { cursor?: string; limit?: number }): Promise<{
    objects: { key: string; etag: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  get(
    key: string,
    options: { onlyIf: { etagMatches: string } },
  ): Promise<{
    body?: ReadableStream;
    httpMetadata?: R2HTTPMetadata;
    customMetadata?: Record<string, string>;
  } | null>;
}

export interface BackupBucket {
  head(key: string): Promise<object | null>;
  put(
    key: string,
    value: ReadableStream | string,
    options?: { httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> },
  ): Promise<unknown>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{
    objects: { key: string; uploaded?: Date }[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string | string[]): Promise<void>;
}

export interface StateStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export async function keyHash(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const copyPrefix = (hash: string): string => `copies/${hash}/`;
export const copyKey = async (key: string, etag: string): Promise<string> =>
  `${copyPrefix(await keyHash(key))}${etag}`;
export const tombstoneKey = async (key: string): Promise<string> => `erased/${await keyHash(key)}`;

/** What the state store holds per bucket kind; ops-monitor reads lastCompleteAt and lastFailures. */
export interface PassState {
  cursor?: string;
  passStartedAt?: string;
  failures: number;
  lastCompleteAt?: string;
  lastFailures?: number;
}

export const stateKey = (kind: string): string => `backup:${kind}`;

function readState(raw: string | null): PassState {
  if (raw === null) return { failures: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<PassState>;
    return { ...parsed, failures: typeof parsed.failures === "number" ? parsed.failures : 0 };
  } catch {
    return { failures: 0 };
  }
}

/** Copies one object unless a copy of this version exists or the key was erased. */
async function copyOne(
  source: SourceBucket,
  backup: BackupBucket,
  key: string,
  etag: string,
): Promise<"copied" | "skipped"> {
  const target = await copyKey(key, etag);
  if (await backup.head(target)) return "skipped";
  const tombstone = await tombstoneKey(key);
  if (await backup.head(tombstone)) return "skipped";
  // Only the version that was listed: if it changed since, the next pass copies the new one.
  const original = await source.get(key, { onlyIf: { etagMatches: etag } });
  if (original?.body === undefined) return "skipped";
  // The original key goes in metadata when it fits R2's limit; if not, the copy is still found by
  // the key's hash (runbooks/restore.md).
  const withKey = { ...original.customMetadata, "backup-of": key, "backup-etag": etag };
  const customMetadata =
    new TextEncoder().encode(JSON.stringify(withKey)).length <= METADATA_LIMIT - 64
      ? withKey
      : { ...original.customMetadata, "backup-etag": etag };
  await backup.put(
    target,
    original.body,
    original.httpMetadata
      ? { httpMetadata: original.httpMetadata, customMetadata }
      : { customMetadata },
  );
  if (await backup.head(tombstone)) {
    await backup.delete(target);
    return "skipped";
  }
  return "copied";
}

export interface BatchResult {
  ran: boolean;
  copied: number;
  failed: number;
  passComplete: boolean;
}

/** One run for one bucket kind: continue the pass in progress, or start one when it is time. */
export async function runBatch(
  kind: string,
  source: SourceBucket,
  backup: BackupBucket,
  store: StateStore,
  now: Date,
): Promise<BatchResult> {
  const state = readState(await store.get(stateKey(kind)));
  if (state.cursor === undefined) {
    const last = state.lastCompleteAt === undefined ? Number.NaN : Date.parse(state.lastCompleteAt);
    if (now.getTime() - last < PASS_GAP_MS) {
      return { ran: false, copied: 0, failed: 0, passComplete: false };
    }
    state.passStartedAt = now.toISOString();
    state.failures = 0;
  }
  let page: Awaited<ReturnType<SourceBucket["list"]>>;
  try {
    page = await source.list({
      limit: BATCH,
      ...(state.cursor === undefined ? {} : { cursor: state.cursor }),
    });
  } catch (error) {
    // A cursor R2 no longer accepts would fail every run: start the pass again instead.
    if (state.cursor !== undefined) {
      delete state.cursor;
      state.passStartedAt = now.toISOString();
      state.failures = 0;
      await store.put(stateKey(kind), JSON.stringify(state));
    }
    throw error;
  }
  let copied = 0;
  let failed = 0;
  for (const { key, etag } of page.objects) {
    try {
      if ((await copyOne(source, backup, key, etag)) === "copied") copied += 1;
    } catch {
      failed += 1;
    }
  }
  state.failures += failed;
  const passComplete = !page.truncated || page.cursor === undefined;
  if (page.truncated && page.cursor !== undefined) {
    state.cursor = page.cursor;
  } else {
    delete state.cursor;
    state.lastCompleteAt = now.toISOString();
    state.lastFailures = state.failures;
  }
  await store.put(stateKey(kind), JSON.stringify(state));
  return { ran: true, copied, failed, passComplete };
}

async function deletePrefix(backup: BackupBucket, prefix: string): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await backup.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
    const found = page.objects.map((object) => object.key);
    if (found.length > 0) {
      await backup.delete(found);
      deleted += found.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return deleted;
}

/** Deletes every copy under a recent tombstone, so no run cut off mid-copy leaves one behind. */
export async function sweepErased(backup: BackupBucket, now: Date): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await backup.list({
      prefix: "erased/",
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const { key, uploaded } of page.objects) {
      // Older tombstones were already swept by the runs after them.
      if (uploaded !== undefined && now.getTime() - uploaded.getTime() > SWEEP_WINDOW_MS) continue;
      deleted += await deletePrefix(backup, copyPrefix(key.slice("erased/".length)));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return deleted;
}

/** Erases every copy of each key, leaving a tombstone first so a copy in progress is undone. */
export async function eraseCopies(backup: BackupBucket, keys: readonly string[]): Promise<number> {
  let deleted = 0;
  for (const key of keys) {
    const hash = await keyHash(key);
    await backup.put(`erased/${hash}`, new Date().toISOString());
    deleted += await deletePrefix(backup, copyPrefix(hash));
  }
  return deleted;
}
