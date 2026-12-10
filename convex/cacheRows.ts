import { v } from "convex/values";

/**
 * The row shapes the sync writes into the `collection` and `wantlist` caches,
 * and the projections from the fetched Discogs data into them.
 *
 * These live together so one test can hold them against each other: every
 * field a cache mutation accepts must be forwarded by the projection that
 * feeds it. The collection projection used to be an inline object literal in
 * `syncSelf`, and it silently dropped genres/styles/rating/discCount/artistIds
 * from the day the free-data pass shipped — the validator accepts their
 * absence (they are optional), so nothing failed. `cacheRows.test.ts` is the
 * guard against that happening again. Add a new cached field HERE, to both
 * the validator and the projection, and the test will tell you if you forgot
 * one.
 *
 * No Convex server imports — only `convex/values` — so the test runs in plain
 * node.
 */

const customFieldValidator = v.object({
  name: v.string(),
  value: v.string(),
  fieldId: v.optional(v.number()),
  type: v.optional(v.string()),
  options: v.optional(v.array(v.string())),
});

/** Fields of one `collection` cache row, minus the owner key. */
export const collectionRowFields = {
  releaseId: v.number(),
  masterId: v.optional(v.number()),
  instanceId: v.number(),
  folderId: v.optional(v.number()),
  artist: v.string(),
  title: v.string(),
  year: v.number(),
  thumb: v.optional(v.string()),
  cover: v.string(),
  folder: v.string(),
  label: v.string(),
  catalogNumber: v.string(),
  format: v.string(),
  mediaCondition: v.string(),
  sleeveCondition: v.string(),
  notes: v.string(),
  customFields: v.optional(v.array(customFieldValidator)),
  dateAdded: v.string(),
  // Free data (Session Builder phase 1). `rating` is never 0 here: the mapper
  // drops Discogs' 0-means-unrated at the boundary.
  genres: v.optional(v.array(v.string())),
  styles: v.optional(v.array(v.string())),
  rating: v.optional(v.number()),
  discCount: v.optional(v.number()),
  artistIds: v.optional(v.array(v.number())),
};

/** Fields of one `wantlist` cache row, minus the owner key. No `rating`:
 *  Discogs only rates copies you own. */
export const wantRowFields = {
  release_id: v.number(),
  master_id: v.optional(v.number()),
  title: v.string(),
  artist: v.string(),
  year: v.number(),
  cover: v.string(),
  thumb: v.optional(v.string()),
  label: v.string(),
  format: v.optional(v.string()),
  genres: v.optional(v.array(v.string())),
  styles: v.optional(v.array(v.string())),
  discCount: v.optional(v.number()),
  artistIds: v.optional(v.array(v.number())),
  /** Discogs `date_added`, "YYYY-MM-DD" (same shape `collection` stores). */
  dateAdded: v.optional(v.string()),
  /** The owner's private Discogs note on the want. `toWantRow` always writes a
   *  string ("" = none): the sync applies rows with `ctx.db.patch`, which
   *  leaves a field alone when it is undefined, so a note deleted on
   *  discogs.com would never clear. Optional only for legacy rows. */
  notes: v.optional(v.string()),
  priority: v.boolean(),
};

/** The fetched-collection shape the projection reads (a structural subset of
 *  `ProxyAlbum` in discogs.ts). */
export interface SyncedAlbum {
  release_id: number;
  master_id?: number;
  instance_id: number;
  folder_id: number;
  title: string;
  artist: string;
  year: number;
  thumb: string;
  cover: string;
  folder: string;
  label: string;
  catalogNumber: string;
  format: string;
  mediaCondition: string;
  sleeveCondition: string;
  notes: string;
  customFields?: { name: string; value: string; fieldId: number; type: string; options?: string[] }[];
  dateAdded: string;
  genres?: string[];
  styles?: string[];
  rating?: number;
  discCount?: number;
  artistIds?: number[];
}

/** The fetched-wantlist shape the projection reads (subset of `ProxyWant`). */
export interface SyncedWant {
  release_id: number;
  master_id?: number;
  title: string;
  artist: string;
  year: number;
  thumb: string;
  cover: string;
  label: string;
  format: string;
  genres?: string[];
  styles?: string[];
  discCount?: number;
  artistIds?: number[];
  dateAdded?: string;
  /** Present only on the signed-in user's own sync (see fetchWantlistInternal);
   *  absent for every other caller, which is how a note can't leak. */
  notes?: string;
  priority: boolean;
}

export function toCollectionRow(a: SyncedAlbum) {
  return {
    releaseId: a.release_id,
    masterId: a.master_id || undefined,
    instanceId: a.instance_id,
    folderId: a.folder_id,
    artist: a.artist,
    title: a.title,
    year: a.year,
    thumb: a.thumb,
    cover: a.cover,
    folder: a.folder,
    label: a.label,
    catalogNumber: a.catalogNumber,
    format: a.format,
    mediaCondition: a.mediaCondition,
    sleeveCondition: a.sleeveCondition,
    notes: a.notes,
    customFields: a.customFields,
    dateAdded: a.dateAdded,
    genres: a.genres,
    styles: a.styles,
    rating: a.rating,
    discCount: a.discCount,
    artistIds: a.artistIds,
  };
}

export function toWantRow(w: SyncedWant) {
  return {
    release_id: w.release_id,
    master_id: w.master_id || undefined,
    title: w.title,
    artist: w.artist,
    year: w.year,
    cover: w.cover,
    thumb: w.thumb || undefined,
    label: w.label,
    format: w.format || undefined,
    genres: w.genres,
    styles: w.styles,
    discCount: w.discCount,
    artistIds: w.artistIds,
    dateAdded: w.dateAdded,
    // Always a string, never undefined — see wantRowFields.notes.
    notes: w.notes ?? "",
    priority: w.priority,
  };
}

// ─── Diff signatures ───
//
// Whether an already-cached row needs patching. Computed on the stored row in
// the query runtime and on the incoming row in the sync action, so both sides
// MUST share this one implementation. Free data is included on purpose: the
// signature is how already-cached rows get backfilled when a field is added —
// leave a field out and existing rows compare equal and never receive it.

type CollectionRowLike = Partial<Record<keyof typeof collectionRowFields, unknown>>;
type WantRowLike = Partial<Record<keyof typeof wantRowFields, unknown>>;

type CustomFieldLike = {
  name: string;
  value: string;
  fieldId?: number;
  type?: string;
  options?: string[];
};

/** Custom fields as positional tuples. Convex hands stored objects back with
 *  their keys SORTED, so a JSON.stringify of the raw objects never matched
 *  the incoming ones and every row carrying custom fields was re-patched on
 *  every sync. Positional tuples compare by value, not by key order. */
function customFieldsKey(fields: unknown): unknown {
  if (!Array.isArray(fields)) return null;
  return (fields as CustomFieldLike[]).map((f) => [
    f.name,
    f.value,
    f.fieldId ?? null,
    f.type ?? null,
    f.options ?? null,
  ]);
}

export function albumSignature(a: CollectionRowLike): string {
  return JSON.stringify([
    a.masterId ?? null,
    a.instanceId,
    a.folderId ?? null,
    a.artist,
    a.title,
    a.year,
    a.thumb ?? null,
    a.cover,
    a.folder,
    a.label,
    a.catalogNumber,
    a.format,
    a.mediaCondition,
    a.sleeveCondition,
    a.notes,
    customFieldsKey(a.customFields),
    a.dateAdded,
    a.genres ?? null,
    a.styles ?? null,
    a.rating ?? null,
    a.discCount ?? null,
    a.artistIds ?? null,
  ]);
}

export function wantSignature(w: WantRowLike): string {
  return JSON.stringify([
    w.master_id ?? null,
    w.title,
    w.artist,
    w.year,
    w.cover,
    w.thumb ?? null,
    w.label,
    w.format ?? null,
    w.genres ?? null,
    w.styles ?? null,
    w.discCount ?? null,
    w.artistIds ?? null,
    w.dateAdded ?? null,
    // undefined (a row from before DW-08) and "" are the same: no note, so
    // the first sync after deploy doesn't rewrite every want.
    w.notes ?? "",
    w.priority,
  ]);
}

// ─── Chunked diff planning ───
//
// The sync used to reconcile a whole collection inside ONE mutation: every
// incoming row as one argument, every existing row read, every insert/patch/
// delete in one transaction. A large collection runs into Convex's
// per-mutation limits on that path and the whole sync fails with nothing
// written. The sync action now reads the cache's signatures page by page,
// plans the diff here, and applies it in bounded chunks.

/** One cached row as the sync sees it: its id, its key, its signature —
 *  and, for the collection, which copy it is. */
export interface CachedSignature<Id extends string> {
  id: Id;
  key: number;
  /** Collection only (DW-04): the cached copy's instance id. */
  instanceId?: number;
  signature: string;
}

export interface CacheDiffPlan<Id extends string, Row> {
  inserts: Row[];
  patches: { id: Id; row: Row }[];
  deletes: Id[];
}

/**
 * Decide what to write. New keys insert, changed signatures patch, unchanged
 * rows are left alone, and cached keys absent from the fetch delete. A key
 * cached more than once (a past race) keeps its first row and deletes the
 * rest. An incoming key seen twice keeps the first. (The collection sync runs
 * a `prepare` first — see collectionSyncKeying: either `stickyCopies`, which
 * leaves one copy per release and puts the cached row to keep first among its
 * duplicates, or `everyCopy`, which keys both sides by instance id.)
 */
export function planCacheDiff<Id extends string, Row>(
  cached: CachedSignature<Id>[],
  incoming: Row[],
  keyOf: (row: Row) => number,
  signatureOf: (row: Row) => string
): CacheDiffPlan<Id, Row> {
  const cachedByKey = new Map<number, CachedSignature<Id>>();
  const deletes: Id[] = [];
  for (const c of cached) {
    if (cachedByKey.has(c.key)) deletes.push(c.id);
    else cachedByKey.set(c.key, c);
  }

  const inserts: Row[] = [];
  const patches: { id: Id; row: Row }[] = [];
  const seen = new Set<number>();
  for (const row of incoming) {
    const key = keyOf(row);
    if (seen.has(key)) continue;
    seen.add(key);
    const existing = cachedByKey.get(key);
    if (!existing) inserts.push(row);
    else if (existing.signature !== signatureOf(row)) patches.push({ id: existing.id, row });
  }

  for (const [key, c] of cachedByKey) {
    if (!seen.has(key)) deletes.push(c.id);
  }
  return { inserts, patches, deletes };
}

/**
 * The sticky dedupe (DW-04, until the DW-04e switch): one copy per release,
 * and never a swap of which one.
 *
 * Discogs returns every copy you own; the cache still holds one per release.
 * Keeping "the first copy met" let the kept copy flip whenever the fetch
 * order did (move a copy to another folder and the next sync could keep the
 * other one), patching the cached row onto a different copy. Harmless while
 * verdicts and plays were keyed by release; once they belong to a copy, it
 * would move them onto a copy the app isn't showing. So, per release:
 *   - keep the copy whose instance id is already cached (the lowest, if the
 *     cache somehow holds two — the same default-copy rule as copies.ts);
 *   - with none cached, keep the lowest instance id.
 * Releases keep their first-appearance position. Where the cache holds two
 * rows for a release, the row of the kept copy goes first, so planCacheDiff
 * patches that one and deletes the other rather than the reverse.
 */
export function stickyCopies<Id extends string, Row extends { releaseId: number; instanceId: number }>(
  cached: CachedSignature<Id>[],
  incoming: Row[]
): { cached: CachedSignature<Id>[]; incoming: Row[] } {
  const cachedInstances = new Map<number, Set<number>>();
  for (const c of cached) {
    if (c.instanceId === undefined) continue;
    const set = cachedInstances.get(c.key) ?? new Set<number>();
    set.add(c.instanceId);
    cachedInstances.set(c.key, set);
  }

  const groups = new Map<number, Row[]>();
  for (const row of incoming) {
    const g = groups.get(row.releaseId);
    if (g) g.push(row);
    else groups.set(row.releaseId, [row]);
  }

  const kept: Row[] = [];
  const keptInstance = new Map<number, number>();
  for (const [releaseId, rows] of groups) {
    const inCache = cachedInstances.get(releaseId);
    const candidates = inCache ? rows.filter((r) => inCache.has(r.instanceId)) : [];
    const pool = candidates.length ? candidates : rows;
    let pick = pool[0];
    for (const r of pool) if (r.instanceId < pick.instanceId) pick = r;
    kept.push(pick);
    keptInstance.set(releaseId, pick.instanceId);
  }

  const byKey = new Map<number, CachedSignature<Id>[]>();
  for (const c of cached) {
    const g = byKey.get(c.key);
    if (g) g.push(c);
    else byKey.set(c.key, [c]);
  }
  const orderedCached: CachedSignature<Id>[] = [];
  for (const [key, rows] of byKey) {
    const want = keptInstance.get(key);
    const i = want === undefined ? -1 : rows.findIndex((c) => c.instanceId === want);
    if (i > 0) orderedCached.push(rows[i], ...rows.slice(0, i), ...rows.slice(i + 1));
    else orderedCached.push(...rows);
  }
  return { cached: orderedCached, incoming: kept };
}

/**
 * The every-copy switch (DW-04e): keep every copy the user owns, one cache
 * row per Discogs instance id, instead of the sticky one per release.
 *
 * Both sides are keyed by instance id: the cached rows' key becomes their
 * `instanceId` (the signature read hands it back beside the release id), and
 * an incoming instance id seen twice keeps its first row. What that does at
 * the moment the switch flips, with the cache holding the sticky copy of each
 * release:
 *   - the cached copy matches its own incoming copy by instance id, so it is
 *     patched or left alone — its verdict and plays (keyed by instance id in
 *     their own tables, which the sync never touches) stay on it;
 *   - every other copy of the release is a new key and is inserted fresh,
 *     with no verdict and no plays;
 *   - nothing is deleted unless that copy really left Discogs.
 * Turning the switch off again (rollback) goes back to `stickyCopies`, which
 * keeps the lowest cached copy and deletes the other rows; their verdicts and
 * plays stay on their instance ids and come back when it is turned on again.
 */
export function everyCopy<Id extends string, Row extends { instanceId: number }>(
  cached: CachedSignature<Id>[],
  incoming: Row[]
): { cached: CachedSignature<Id>[]; incoming: Row[] } {
  const seen = new Set<number>();
  const kept: Row[] = [];
  for (const row of incoming) {
    if (seen.has(row.instanceId)) continue;
    seen.add(row.instanceId);
    kept.push(row);
  }
  return {
    // `instanceId` is required on every collection row; a signature read
    // without one would be a bug, and keying it by its release id would
    // quietly reintroduce the per-release diff for that row.
    cached: cached.map((c) => {
      if (c.instanceId === undefined) throw new Error("everyCopy: cached row without an instanceId");
      return { ...c, key: c.instanceId };
    }),
    incoming: kept,
  };
}

/**
 * Whether `HG_EVERY_COPY` turns the switch on. Off unless set to 1/true/on
 * (case-insensitive): an unset or mistyped var leaves the sticky one copy per
 * release in place, which is the safe side — the switch must never turn on by
 * accident, because a shipped build that folds by release would show both
 * copies of a Cut release as Cut.
 */
export function everyCopyEnabled(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

/**
 * How the collection sync keys its diff, in one place so `syncSelf` and the
 * tests that drive the real internal functions can't drift apart. `byInstance`
 * is passed through to `collection.applySyncChunk`, whose race-guard upsert
 * otherwise falls back to the release's row.
 */
export function collectionSyncKeying<Id extends string, Row extends { releaseId: number; instanceId: number }>(
  everyCopyOn: boolean
): {
  keyOf: (row: Row) => number;
  prepare: (cached: CachedSignature<Id>[], incoming: Row[]) => { cached: CachedSignature<Id>[]; incoming: Row[] };
  byInstance: boolean;
} {
  return everyCopyOn
    ? { keyOf: (row) => row.instanceId, prepare: everyCopy, byInstance: true }
    : { keyOf: (row) => row.releaseId, prepare: stickyCopies, byInstance: false };
}

/** Rows per write mutation. Rows carry custom fields and notes, so this is
 *  sized well under the per-mutation argument and write limits. */
export const SYNC_UPSERT_CHUNK = 200;
/** Deletes carry only an id. */
export const SYNC_DELETE_CHUNK = 1000;

/**
 * Split a plan into mutation-sized chunks. Every insert and patch chunk comes
 * before any delete chunk, so a sync that fails partway can leave a row
 * stale but never removes one the fetch still returned.
 */
export function chunkCacheDiff<Id extends string, Row>(
  plan: CacheDiffPlan<Id, Row>,
  upsertChunk = SYNC_UPSERT_CHUNK,
  deleteChunk = SYNC_DELETE_CHUNK
): CacheDiffPlan<Id, Row>[] {
  const chunks: CacheDiffPlan<Id, Row>[] = [];
  const upserts: ({ kind: "insert"; row: Row } | { kind: "patch"; id: Id; row: Row })[] = [
    ...plan.inserts.map((row) => ({ kind: "insert" as const, row })),
    ...plan.patches.map((p) => ({ kind: "patch" as const, ...p })),
  ];
  for (let i = 0; i < upserts.length; i += upsertChunk) {
    const slice = upserts.slice(i, i + upsertChunk);
    chunks.push({
      inserts: slice.flatMap((u) => (u.kind === "insert" ? [u.row] : [])),
      patches: slice.flatMap((u) => (u.kind === "patch" ? [{ id: u.id, row: u.row }] : [])),
      deletes: [],
    });
  }
  for (let i = 0; i < plan.deletes.length; i += deleteChunk) {
    chunks.push({ inserts: [], patches: [], deletes: plan.deletes.slice(i, i + deleteChunk) });
  }
  return chunks;
}

/**
 * Reconcile one cache table with a fresh fetch: page through the cache's
 * signatures, plan inserts/patches/deletes, and write them in bounded chunks
 * (inserts and patches first, deletes last — see chunkCacheDiff). Replaces the
 * single applyDiff mutation that carried a whole collection in one
 * transaction and failed outright once a collection outgrew Convex's
 * per-mutation limits.
 */
export async function syncCacheInChunks<Id extends string, Row>(opts: {
  incoming: Row[];
  keyOf: (row: Row) => number;
  signatureOf: (row: Row) => string;
  readPage: (cursor: string | null) => Promise<{
    page: CachedSignature<Id>[];
    isDone: boolean;
    continueCursor: string;
  }>;
  writeChunk: (chunk: CacheDiffPlan<Id, Row>) => Promise<unknown>;
  /** Runs on the full cached read and the incoming rows before planning
   *  (the collection sync passes `stickyCopies`). */
  prepare?: (
    cached: CachedSignature<NoInfer<Id>>[],
    incoming: NoInfer<Row>[]
  ) => { cached: CachedSignature<NoInfer<Id>>[]; incoming: NoInfer<Row>[] };
}): Promise<{ added: number; removed: number; updated: number }> {
  const cached: CachedSignature<Id>[] = [];
  let cursor: string | null = null;
  for (;;) {
    const result = await opts.readPage(cursor);
    cached.push(...result.page);
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  const prepared = opts.prepare
    ? opts.prepare(cached, opts.incoming)
    : { cached, incoming: opts.incoming };
  const plan = planCacheDiff(prepared.cached, prepared.incoming, opts.keyOf, opts.signatureOf);
  for (const chunk of chunkCacheDiff(plan)) await opts.writeChunk(chunk);
  return {
    added: plan.inserts.length,
    removed: plan.deletes.length,
    updated: plan.patches.length,
  };
}
