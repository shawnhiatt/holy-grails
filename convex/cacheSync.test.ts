// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest, type TestConvex } from "convex-test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import * as collectionModule from "./collection";
import {
  albumSignature,
  collectionSyncKeying,
  everyCopy,
  everyCopyEnabled,
  stickyCopies,
  syncCacheInChunks,
  toCollectionRow,
  toWantRow,
  wantSignature,
  type SyncedAlbum,
  type SyncedWant,
} from "./cacheRows";

const modules = import.meta.glob("./**/*.ts");

/**
 * The chunked sync write (bug hunt H5). The collection and wantlist used to be
 * reconciled inside one applyDiff mutation carrying the whole collection;
 * these drive the replacement end to end — the paged signature read, the
 * planner, and the chunked writes — through the real internal functions.
 */

const USER = "collector";
const OTHER = "someone_else";

const album = (releaseId: number, overrides: Partial<SyncedAlbum> = {}): SyncedAlbum => ({
  release_id: releaseId,
  instance_id: releaseId * 10,
  folder_id: 1,
  title: `Title ${releaseId}`,
  artist: `Artist ${releaseId}`,
  year: 1990,
  thumb: "",
  cover: `cover-${releaseId}`,
  folder: "Uncategorized",
  label: "Label",
  catalogNumber: "CAT",
  format: "Vinyl, LP",
  mediaCondition: "",
  sleeveCondition: "",
  notes: "",
  dateAdded: "2024-01-01",
  ...overrides,
});

const want = (releaseId: number, overrides: Partial<SyncedWant> = {}): SyncedWant => ({
  release_id: releaseId,
  title: `Want ${releaseId}`,
  artist: `Artist ${releaseId}`,
  year: 1990,
  thumb: "",
  cover: `cover-${releaseId}`,
  label: "Label",
  format: "Vinyl, LP",
  priority: false,
  ...overrides,
});

type T = TestConvex<typeof schema>;

// Mirrors syncSelf: the same keying it picks from HG_EVERY_COPY — the sticky
// dedupe when off (DW-04), one row per copy when on (DW-04e).
function syncCollection(t: T, username: string, albums: SyncedAlbum[], everyCopyOn = false) {
  const keying = collectionSyncKeying<Id<"collection">, ReturnType<typeof toCollectionRow>>(everyCopyOn);
  return syncCacheInChunks<Id<"collection">, ReturnType<typeof toCollectionRow>>({
    incoming: albums.map(toCollectionRow),
    keyOf: keying.keyOf,
    signatureOf: albumSignature,
    prepare: keying.prepare,
    readPage: (cursor) => t.query(internal.collection.syncSignaturesPage, { username, cursor }),
    writeChunk: (chunk) =>
      t.mutation(internal.collection.applySyncChunk, { username, byInstance: keying.byInstance, ...chunk }),
  });
}

function syncWantlist(t: T, username: string, wants: SyncedWant[]) {
  return syncCacheInChunks({
    incoming: wants.map(toWantRow),
    keyOf: (row) => row.release_id,
    signatureOf: wantSignature,
    readPage: (cursor) => t.query(internal.wantlist.syncSignaturesPage, { username, cursor }),
    writeChunk: (chunk) => t.mutation(internal.wantlist.applySyncChunk, { username, ...chunk }),
  });
}

const collectionRows = (t: T, username: string) =>
  t.run((ctx) =>
    ctx.db
      .query("collection")
      .withIndex("by_username", (q) => q.eq("discogsUsername", username))
      .collect()
  );

describe("chunked collection sync", () => {
  it("writes a collection larger than one page and one chunk", async () => {
    const t = convexTest(schema, modules);
    const albums = Array.from({ length: 1234 }, (_, i) => album(i + 1));
    expect(await syncCollection(t, USER, albums)).toEqual({ added: 1234, removed: 0, updated: 0 });
    expect(await collectionRows(t, USER)).toHaveLength(1234);
  });

  it("a second identical sync writes nothing", async () => {
    const t = convexTest(schema, modules);
    const albums = Array.from({ length: 600 }, (_, i) => album(i + 1));
    await syncCollection(t, USER, albums);
    expect(await syncCollection(t, USER, albums)).toEqual({ added: 0, removed: 0, updated: 0 });
  });

  it("rows with custom fields and free data compare equal after a round trip", async () => {
    const t = convexTest(schema, modules);
    const rich = [
      album(1, {
        customFields: [
          { name: "Shelf", value: "A3", fieldId: 4, type: "textarea" },
          { name: "Grade", value: "", fieldId: 5, type: "dropdown", options: ["Good", "Bad"] },
        ],
        genres: ["Jazz"],
        styles: ["Modal"],
        rating: 3,
        discCount: 2,
        artistIds: [5, 9],
        master_id: 77,
        thumb: "t.jpg",
      }),
    ];
    await syncCollection(t, USER, rich);
    expect(await syncCollection(t, USER, rich)).toEqual({ added: 0, removed: 0, updated: 0 });
  });

  it("patches changed rows, adds new ones, removes missing ones", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [album(1), album(2), album(3)]);
    const diff = await syncCollection(t, USER, [
      album(1),
      album(2, { rating: 4, genres: ["Jazz"] }),
      album(4),
    ]);
    expect(diff).toEqual({ added: 1, removed: 1, updated: 1 });
    const rows = await collectionRows(t, USER);
    expect(rows.map((r) => r.releaseId).sort()).toEqual([1, 2, 4]);
    const two = rows.find((r) => r.releaseId === 2)!;
    expect(two.rating).toBe(4);
    expect(two.genres).toEqual(["Jazz"]);
  });

  it("backfills free data onto rows cached before it was forwarded (C1)", async () => {
    const t = convexTest(schema, modules);
    // What every existing cache row looks like: synced with the fields dropped.
    await syncCollection(t, USER, [album(7)]);
    await syncCollection(t, USER, [album(7, { genres: ["Soul"], styles: ["Funk"], rating: 5 })]);
    const [row] = await collectionRows(t, USER);
    expect(row.genres).toEqual(["Soul"]);
    expect(row.rating).toBe(5);
  });

  it("removes duplicate cache rows left by a past race", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [album(1)]);
    await t.run(async (ctx) => {
      await ctx.db.insert("collection", { discogsUsername: USER, ...toCollectionRow(album(1)) });
    });
    expect(await collectionRows(t, USER)).toHaveLength(2);
    await syncCollection(t, USER, [album(1)]);
    expect(await collectionRows(t, USER)).toHaveLength(1);
  });

  it("never touches another user's rows", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, OTHER, [album(1), album(2)]);
    await syncCollection(t, USER, [album(1)]);
    await syncCollection(t, USER, []);
    expect(await collectionRows(t, OTHER)).toHaveLength(2);
  });

  it("applySyncChunk refuses to patch or delete a row owned by someone else", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, OTHER, [album(1)]);
    const [theirs] = await collectionRows(t, OTHER);
    await t.mutation(internal.collection.applySyncChunk, {
      username: USER,
      inserts: [],
      patches: [{ id: theirs._id, row: toCollectionRow(album(1, { title: "hijacked" })) }],
      deletes: [theirs._id],
    });
    const [after] = await collectionRows(t, OTHER);
    expect(after.title).toBe("Title 1");
    // The stray patch became an upsert for the caller's own cache instead.
    const mine = await collectionRows(t, USER);
    expect(mine.map((r) => r.title)).toEqual(["hijacked"]);
  });

  it("an insert for a release another sync already cached patches it instead of duplicating", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [album(1)]);
    await t.mutation(internal.collection.applySyncChunk, {
      username: USER,
      inserts: [toCollectionRow(album(1, { notes: "second sync" }))],
      patches: [],
      deletes: [],
    });
    const rows = await collectionRows(t, USER);
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).toBe("second sync");
  });
});

describe("chunked wantlist sync", () => {
  it("adds, patches and removes across more than one page", async () => {
    const t = convexTest(schema, modules);
    const wants = Array.from({ length: 700 }, (_, i) => want(i + 1));
    expect(await syncWantlist(t, USER, wants)).toEqual({ added: 700, removed: 0, updated: 0 });
    const next = [...wants.slice(1), want(9999)];
    next[0] = want(2, { genres: ["Jazz"] });
    expect(await syncWantlist(t, USER, next)).toEqual({ added: 1, removed: 1, updated: 1 });
    const rows = await t.run((ctx) =>
      ctx.db
        .query("wantlist")
        .withIndex("by_username", (q) => q.eq("discogs_username", USER))
        .collect()
    );
    expect(rows).toHaveLength(700);
    expect(rows.find((r) => r.release_id === 2)?.genres).toEqual(["Jazz"]);
  });
});

describe("sticky dedupe: one copy per release, never a swap (DW-04)", () => {
  // Two copies of release 1: instance 10 and instance 11, in different folders.
  const copyLow = album(1, { instance_id: 10, folder_id: 2, folder: "Jazz" });
  const copyHigh = album(1, { instance_id: 11, folder_id: 3, folder: "Shelf" });

  it("with nothing cached, keeps the lowest instance id whatever the fetch order", async () => {
    for (const order of [[copyLow, copyHigh], [copyHigh, copyLow]]) {
      const t = convexTest(schema, modules);
      await syncCollection(t, USER, order);
      const rows = await collectionRows(t, USER);
      expect(rows.map((r) => r.instanceId)).toEqual([10]);
    }
  });

  it("keeps the copy already cached when the fetch order flips", async () => {
    const t = convexTest(schema, modules);
    // The app has been showing the higher copy (e.g. cached before the
    // lower one was fetched first).
    await syncCollection(t, USER, [copyHigh]);
    expect(await syncCollection(t, USER, [copyLow, copyHigh])).toEqual({ added: 0, removed: 0, updated: 0 });
    expect(await syncCollection(t, USER, [copyHigh, copyLow])).toEqual({ added: 0, removed: 0, updated: 0 });
    const rows = await collectionRows(t, USER);
    expect(rows.map((r) => [r.instanceId, r.folder])).toEqual([[11, "Shelf"]]);
  });

  it("moves to the other copy only when the cached copy is really gone", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [copyHigh]);
    expect(await syncCollection(t, USER, [copyLow])).toEqual({ added: 0, removed: 0, updated: 1 });
    expect((await collectionRows(t, USER)).map((r) => r.instanceId)).toEqual([10]);
  });

  it("a cache holding two copies keeps the lowest and deletes the other, not the reverse", async () => {
    const t = convexTest(schema, modules);
    // An app add cached the higher copy first, then a sync cached the lower.
    await t.run(async (ctx) => {
      await ctx.db.insert("collection", { discogsUsername: USER, ...toCollectionRow(copyHigh) });
      await ctx.db.insert("collection", { discogsUsername: USER, ...toCollectionRow(copyLow) });
    });
    const [highRow, lowRow] = await collectionRows(t, USER);
    expect(await syncCollection(t, USER, [copyHigh, copyLow])).toEqual({ added: 0, removed: 1, updated: 0 });
    const rows = await collectionRows(t, USER);
    // The lower copy's own row survives untouched; the higher one's is gone.
    expect(rows.map((r) => r._id)).toEqual([lowRow._id]);
    expect(rows[0].instanceId).toBe(10);
    expect(rows.some((r) => r._id === highRow._id)).toBe(false);
  });

  it("releases with one copy sync exactly as before", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [album(1), album(2), album(3)]);
    expect(await syncCollection(t, USER, [album(3), album(2), album(1)])).toEqual({ added: 0, removed: 0, updated: 0 });
  });

  it("stickyCopies keeps each release at its first position", () => {
    const rows = [album(5), copyHigh, album(6), copyLow].map(toCollectionRow);
    const out = stickyCopies([], rows);
    expect(out.incoming.map((r) => [r.releaseId, r.instanceId])).toEqual([[5, 50], [1, 10], [6, 60]]);
  });
});

describe("every copy: the HG_EVERY_COPY switch (DW-04e)", () => {
  // Two copies of release 1 (instances 10 and 11) plus a one-copy release 2.
  const copyLow = album(1, { instance_id: 10, folder_id: 2, folder: "Jazz" });
  const copyHigh = album(1, { instance_id: 11, folder_id: 3, folder: "Shelf" });
  const single = album(2);
  const fetchAll = [copyHigh, single, copyLow];

  const tags = (t: T) =>
    t.run((ctx) =>
      ctx.db
        .query("purge_tags")
        .withIndex("by_username", (q) => q.eq("discogs_username", USER))
        .collect()
    );
  const plays = (t: T) =>
    t.run((ctx) =>
      ctx.db
        .query("last_played")
        .withIndex("by_username", (q) => q.eq("discogs_username", USER))
        .collect()
    );
  const removals = (t: T) => t.run((ctx) => ctx.db.query("collection_removals").collect());

  /** The state the switch meets: the sticky cache (copy 10 shown), with a
   *  Cut and a play on it, migrated to its instance id. */
  async function beforeSwitch(t: T) {
    await syncCollection(t, USER, fetchAll);
    await t.run(async (ctx) => {
      await ctx.db.insert("purge_tags", {
        discogs_username: USER,
        release_id: 1,
        instance_id: 10,
        tag: "cut",
        tagged_at: 100,
      });
      await ctx.db.insert("last_played", {
        discogs_username: USER,
        release_id: 1,
        instance_id: 10,
        played_at: 200,
      });
    });
    const rows = await collectionRows(t, USER);
    expect(rows.map((r) => r.instanceId)).toEqual([10, 20]);
    return rows;
  }

  it("an incoming fetch with two copies inserts the second and patches neither copy's verdict", async () => {
    const t = convexTest(schema, modules);
    const [cachedCopy] = await beforeSwitch(t);
    const tagsBefore = await tags(t);
    const playsBefore = await plays(t);

    expect(await syncCollection(t, USER, fetchAll, true)).toEqual({ added: 1, removed: 0, updated: 0 });

    const rows = await collectionRows(t, USER);
    expect(rows.map((r) => [r.releaseId, r.instanceId, r.folder]).sort()).toEqual([
      [1, 10, "Jazz"],
      [1, 11, "Shelf"],
      [2, 20, "Uncategorized"],
    ]);
    // The copy the app has been showing is the same row, untouched.
    expect(rows.find((r) => r.instanceId === 10)).toEqual(cachedCopy);
    // Verdicts and plays are exactly where they were: the Cut stays on 10,
    // and the new copy 11 gets none.
    expect(await tags(t)).toEqual(tagsBefore);
    expect(await plays(t)).toEqual(playsBefore);
    expect((await tags(t)).some((x) => x.instance_id === 11)).toBe(false);
    // Nothing left, so nothing is logged as a removal.
    expect(await removals(t)).toEqual([]);
  });

  it("a second sync with every copy on writes nothing, whatever the fetch order", async () => {
    const t = convexTest(schema, modules);
    await beforeSwitch(t);
    await syncCollection(t, USER, fetchAll, true);
    expect(await syncCollection(t, USER, [copyLow, single, copyHigh], true)).toEqual({
      added: 0,
      removed: 0,
      updated: 0,
    });
    expect(await collectionRows(t, USER)).toHaveLength(3);
  });

  it("an edit to one copy patches that copy's row only", async () => {
    const t = convexTest(schema, modules);
    await beforeSwitch(t);
    await syncCollection(t, USER, fetchAll, true);
    const edited = album(1, { instance_id: 11, folder_id: 3, folder: "Shelf", notes: "the clean one" });
    expect(await syncCollection(t, USER, [copyLow, single, edited], true)).toEqual({
      added: 0,
      removed: 0,
      updated: 1,
    });
    const rows = await collectionRows(t, USER);
    expect(rows.find((r) => r.instanceId === 11)?.notes).toBe("the clean one");
    expect(rows.find((r) => r.instanceId === 10)?.notes).toBe("");
  });

  it("a copy that really left is deleted and logged; the other copy of the release stays", async () => {
    const t = convexTest(schema, modules);
    await beforeSwitch(t);
    await syncCollection(t, USER, fetchAll, true);
    expect(await syncCollection(t, USER, [copyHigh, single], true)).toEqual({ added: 0, removed: 1, updated: 0 });
    expect((await collectionRows(t, USER)).map((r) => r.instanceId).sort()).toEqual([11, 20]);
    expect((await removals(t)).map((r) => [r.releaseId, r.instanceId])).toEqual([[1, 10]]);
    // The departed copy's verdict and play stay on their rows.
    expect((await tags(t)).map((x) => [x.instance_id, x.tag])).toEqual([[10, "cut"]]);
    expect(await plays(t)).toHaveLength(1);
  });

  it("turning the switch off returns to one row per release and keeps the second copy's verdict row", async () => {
    const t = convexTest(schema, modules);
    await beforeSwitch(t);
    await syncCollection(t, USER, fetchAll, true);
    await t.run((ctx) =>
      ctx.db.insert("purge_tags", {
        discogs_username: USER,
        release_id: 1,
        instance_id: 11,
        tag: "keep",
        tagged_at: 300,
      })
    );
    const tagsOn = await tags(t);

    // Rollback: the sticky dedupe keeps the lowest cached copy (10).
    expect(await syncCollection(t, USER, fetchAll, false)).toEqual({ added: 0, removed: 1, updated: 0 });
    expect((await collectionRows(t, USER)).map((r) => r.instanceId)).toEqual([10, 20]);
    // Both verdict rows survive — the sync never touches purge_tags.
    expect(await tags(t)).toEqual(tagsOn);
    // The second copy's row is logged as a removal (the cosmetic "−1").
    expect((await removals(t)).map((r) => r.instanceId)).toEqual([11]);

    // On again: copy 11 comes back as a new row, and its Keep is still on 11.
    expect(await syncCollection(t, USER, fetchAll, true)).toEqual({ added: 1, removed: 0, updated: 0 });
    expect((await collectionRows(t, USER)).map((r) => r.instanceId).sort()).toEqual([10, 11, 20]);
    expect(await tags(t)).toEqual(tagsOn);
  });

  it("applySyncChunk with byInstance inserts a second copy as its own row", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [copyLow]);
    await t.mutation(internal.collection.applySyncChunk, {
      username: USER,
      byInstance: true,
      inserts: [toCollectionRow(copyHigh)],
      patches: [],
      deletes: [],
    });
    expect((await collectionRows(t, USER)).map((r) => r.instanceId)).toEqual([10, 11]);
  });

  it("applySyncChunk patches a copy another sync already cached, by instance id", async () => {
    const t = convexTest(schema, modules);
    await syncCollection(t, USER, [copyLow, copyHigh], true);
    await t.mutation(internal.collection.applySyncChunk, {
      username: USER,
      byInstance: true,
      inserts: [toCollectionRow(album(1, { instance_id: 11, folder_id: 3, folder: "Shelf", notes: "raced" }))],
      patches: [],
      deletes: [],
    });
    const rows = await collectionRows(t, USER);
    expect(rows.map((r) => [r.instanceId, r.notes])).toEqual([[10, ""], [11, "raced"]]);
  });

  it("removes a duplicate row for the same copy left by a past race", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("collection", { discogsUsername: USER, ...toCollectionRow(copyLow) });
      await ctx.db.insert("collection", { discogsUsername: USER, ...toCollectionRow(copyLow) });
    });
    const [keep] = await collectionRows(t, USER);
    expect(await syncCollection(t, USER, [copyLow, copyHigh], true)).toEqual({ added: 1, removed: 1, updated: 0 });
    const rows = await collectionRows(t, USER);
    expect(rows.map((r) => r.instanceId)).toEqual([10, 11]);
    expect(rows[0]._id).toBe(keep._id);
  });

  it("everyCopy keys the cache by instance id and keeps the first of a repeated incoming copy", () => {
    const cached = [{ id: "a", key: 1, instanceId: 10, signature: "s" }];
    const out = everyCopy(cached, [copyLow, copyHigh, copyLow].map(toCollectionRow));
    expect(out.cached).toEqual([{ id: "a", key: 10, instanceId: 10, signature: "s" }]);
    expect(out.incoming.map((r) => r.instanceId)).toEqual([10, 11]);
    expect(() => everyCopy([{ id: "b", key: 1, signature: "s" }], [])).toThrow("instanceId");
  });

  it("the switch is off unless HG_EVERY_COPY says on", () => {
    for (const on of ["1", "true", "TRUE", " on "]) expect(everyCopyEnabled(on)).toBe(true);
    for (const off of [undefined, "", "0", "false", "off", "yes", "2"]) expect(everyCopyEnabled(off)).toBe(false);
  });

  it("collection:getByUsername is gone, so an old client errors into the stale-build reload", () => {
    // An old PWA tab (or a native build below HG_MIN_NATIVE_BUILD) folds
    // verdicts by release and would show both copies of a Cut release as
    // Cut. The missing function is what moves it on; don't re-add it.
    expect("getByUsername" in collectionModule).toBe(false);
    expect("getCopies" in collectionModule).toBe(true);
  });
});

describe("syncSelf end to end: the sticky copy survives a folder reorder (DW-04)", () => {
  const TOKEN = "tok-collector";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "X-Discogs-Ratelimit-Remaining": "60" },
    });
  const release = (id: number, instance: number) => ({
    id,
    instance_id: instance,
    rating: 0,
    date_added: "2024-01-01T00:00:00-08:00",
    basic_information: {
      id,
      title: `Title ${id}`,
      year: 1990,
      artists: [{ name: `Artist ${id}`, anv: "" }],
      labels: [{ name: "Label", catno: "CAT" }],
      formats: [{ name: "Vinyl", qty: "1" }],
      cover_image: `cover-${id}`,
      thumb: "",
    },
  });

  /** Folders 2 and 3 each hold a copy of release 1; `order` is the folder
   *  list order Discogs returns, which decides which copy is met first. */
  function stubDiscogs(order: number[]) {
    const byFolder: Record<number, unknown[]> = { 2: [release(1, 10), release(2, 20)], 3: [release(1, 11)] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/collection/folders")) {
          return json({
            folders: [
              { id: 0, name: "All", count: 3 },
              ...order.map((id) => ({ id, name: `F${id}`, count: byFolder[id].length })),
            ],
          });
        }
        if (url.includes("/collection/fields")) return json({ fields: [] });
        const m = url.match(/\/collection\/folders\/(\d+)\/releases/);
        if (m) {
          const items = byFolder[Number(m[1])] ?? [];
          return json({ pagination: { pages: 1, page: 1, items: items.length }, releases: items });
        }
        if (url.includes("/wants")) return json({ pagination: { pages: 1, page: 1, items: 0 }, wants: [] });
        if (url.includes("/collection/value")) return json({ minimum: "$1", median: "$2", maximum: "$3" });
        if (url.endsWith(`/users/${USER}`)) return json({ username: USER, num_collection: 3, num_wantlist: 0 });
        return json({ message: "unexpected" }, 404);
      })
    );
  }

  beforeEach(() => {
    vi.stubEnv("DISCOGS_CONSUMER_KEY", "key");
    vi.stubEnv("DISCOGS_CONSUMER_SECRET", "secret");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function seed(t: T) {
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        discogs_username: USER,
        access_token: "access",
        token_secret: "secret",
        created_at: Date.now(),
      });
      await ctx.db.insert("auth_sessions", { session_token: TOKEN, discogs_username: USER, created_at: Date.now() });
    });
  }

  it("keeps the cached copy (11) when the folder holding the other copy comes first", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs([3, 2]);
    const first = await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect(first.albumCount).toBe(2);
    // Nothing cached yet: the lowest copy wins, not the first one met.
    expect((await collectionRows(t, USER)).find((r) => r.releaseId === 1)?.instanceId).toBe(10);

    // Pretend the app had been showing copy 11 (cached before the sticky rule).
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("collection").collect()).find((r) => r.releaseId === 1)!;
      await ctx.db.patch(row._id, { instanceId: 11, folderId: 3, folder: "F3" });
    });
    for (const order of [[2, 3], [3, 2]]) {
      stubDiscogs(order);
      await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
      const rows = await collectionRows(t, USER);
      expect(rows.filter((r) => r.releaseId === 1).map((r) => r.instanceId)).toEqual([11]);
      expect(rows).toHaveLength(2);
    }
  });
  it("with HG_EVERY_COPY on, syncSelf caches both copies; off again, back to one", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs([2, 3]);
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect((await collectionRows(t, USER)).map((r) => r.instanceId)).toEqual([10, 20]);

    vi.stubEnv("HG_EVERY_COPY", "1");
    const on = await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect(on.collDiff).toEqual({ added: 1, removed: 0, updated: 0 });
    expect(on.albumCount).toBe(3); // copies, as Discogs counts them
    expect((await collectionRows(t, USER)).map((r) => r.instanceId).sort()).toEqual([10, 11, 20]);

    vi.stubEnv("HG_EVERY_COPY", "");
    const off = await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect(off.collDiff).toEqual({ added: 0, removed: 1, updated: 0 });
    expect(off.albumCount).toBe(2);
    expect((await collectionRows(t, USER)).map((r) => r.instanceId)).toEqual([10, 20]);
  });
});
