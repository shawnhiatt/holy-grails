// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { toWantRow, type SyncedWant } from "./cacheRows";
import { BLANK_NOTE, noteForDiscogs, noteFromDiscogs } from "./wantNote";

const modules = import.meta.glob("./**/*.ts");

/**
 * DW-08 want notes, against a stubbed Discogs (never the real one: dev and
 * prod share Shawn's real account). Covers the read (the owner's sync stores
 * the note, and a change or a deletion on discogs.com follows), the write
 * (`proxyEditWantNotes` then `wantlist.updateNotes`), and the privacy rule
 * (a followed user's notes are never stored).
 */

const USER = "owner";
const OTHER = "someone-else";
const TOKEN = "tok-owner";
const OTHER_TOKEN = "tok-other";
const CONSUMER_SECRET = "c-secret";
const TOKEN_SECRET = "t-secret";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Discogs-Ratelimit-Remaining": "60" },
  });

// ─── OAuth verification (same as searchImages.test.ts) ───

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function hmacSha1Base64(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data)));
  return btoa(String.fromCharCode(...sig));
}

async function isValidSignature(method: string, url: string, header: string): Promise<boolean> {
  const oauth: Record<string, string> = {};
  for (const m of header.replace(/^OAuth /, "").matchAll(/(\w+)="([^"]*)"/g)) {
    oauth[m[1]] = decodeURIComponent(m[2]);
  }
  const given = oauth.oauth_signature;
  delete oauth.oauth_signature;
  const u = new URL(url);
  const pairs: [string, string][] = Object.entries(oauth);
  u.searchParams.forEach((v, k) => pairs.push([k, v]));
  const norm = pairs
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const base = [method, enc(`${u.origin}${u.pathname}`), enc(norm)].join("&");
  return given === (await hmacSha1Base64(`${enc(CONSUMER_SECRET)}&${enc(TOKEN_SECRET)}`, base));
}

// ─── Fixtures ───

const basicInfo = (id: number) => ({
  id,
  title: `Title ${id}`,
  year: 1990,
  artists: [{ name: `Artist ${id}`, anv: "" }],
  labels: [{ name: "Label", catno: "CAT" }],
  formats: [{ name: "Vinyl", qty: "1" }],
  cover_image: `cover-${id}`,
  thumb: `thumb-${id}`,
});

/** A want as Discogs returns it; `notes` is omitted entirely when undefined. */
const discogsWant = (id: number, notes?: string) => ({
  id,
  date_added: "2024-01-01T00:00:00-08:00",
  ...(notes === undefined ? {} : { notes }),
  basic_information: basicInfo(id),
});

type Call = { method: string; url: string; body?: string; contentType?: string; signed: boolean };

/**
 * Stub every Discogs URL the own-sync touches. `wants` is what the wantlist
 * endpoint answers with; `edit` answers the POST that edits a want.
 */
function stubDiscogs(opts: {
  wants?: () => unknown[];
  edit?: () => Response;
  followedWants?: () => unknown[];
}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const signed = await isValidSignature(method, url, headers.Authorization ?? "");
      calls.push({
        method,
        url,
        body: typeof init?.body === "string" ? init.body : undefined,
        contentType: headers["Content-Type"],
        signed,
      });
      if (method === "POST" && /\/wants\/\d+$/.test(url)) {
        if (opts.edit) return opts.edit();
        // Like the real one: a blank note is ignored and the old one comes
        // back, with a 200 (live edit, 2026-12-09).
        const sent = JSON.parse(String(init?.body ?? "{}")).notes;
        return json({ id: 1, notes: typeof sent === "string" && sent.trim() ? sent : "old note" });
      }
      if (url.includes(`/users/${OTHER}/wants`)) {
        const wants = opts.followedWants?.() ?? [];
        return json({ pagination: { pages: 1, page: 1, items: wants.length }, wants });
      }
      if (url.includes("/wants")) {
        const wants = opts.wants?.() ?? [];
        return json({ pagination: { pages: 1, page: 1, items: wants.length }, wants });
      }
      if (url.endsWith("/collection/folders")) return json({ folders: [{ id: 0, name: "All", count: 0 }] });
      if (url.includes("/collection/fields")) return json({ fields: [] });
      if (url.includes("/collection/folders/0/releases"))
        return json({ pagination: { pages: 1, page: 1, items: 0 }, releases: [] });
      if (url.includes("/collection/value")) return json({ minimum: "$1", median: "$2", maximum: "$3" });
      if (url.endsWith(`/users/${USER}`)) return json({ username: USER, num_collection: 0, num_wantlist: 0 });
      if (url.endsWith(`/users/${OTHER}`)) return json({ username: OTHER, avatar_url: "a.jpg" });
      return json({ message: "unexpected" }, 404);
    })
  );
  return calls;
}

type T = ReturnType<typeof convexTest>;

async function seed(t: T) {
  await t.run(async (ctx) => {
    for (const [name, token] of [
      [USER, TOKEN],
      [OTHER, OTHER_TOKEN],
    ] as const) {
      await ctx.db.insert("users", {
        discogs_username: name,
        access_token: "access",
        token_secret: TOKEN_SECRET,
        created_at: Date.now(),
      });
      await ctx.db.insert("auth_sessions", {
        session_token: token,
        discogs_username: name,
        created_at: Date.now(),
      });
    }
  });
}

const wantRows = (t: T, username = USER) =>
  t.run(async (ctx) =>
    (await ctx.db.query("wantlist").collect())
      .filter((r) => r.discogs_username === username)
      .sort((a, b) => a.release_id - b.release_id)
  );

const baseWant = (id: number): SyncedWant => ({
  release_id: id,
  title: `Title ${id}`,
  artist: `Artist ${id}`,
  year: 1990,
  thumb: `thumb-${id}`,
  cover: `cover-${id}`,
  label: "Label",
  format: "Vinyl",
  genres: undefined,
  styles: undefined,
  discCount: 1,
  artistIds: undefined,
  dateAdded: "2024-01-01",
  priority: false,
});

beforeEach(() => {
  vi.stubEnv("DISCOGS_CONSUMER_KEY", "key");
  vi.stubEnv("DISCOGS_CONSUMER_SECRET", CONSUMER_SECRET);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// ─── Read ───

describe("want notes arrive with the sync", () => {
  it("stores the owner's note, with no extra Discogs request", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const calls = stubDiscogs({ wants: () => [discogsWant(1, "first press only"), discogsWant(2, "under $40")] });
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    const rows = await wantRows(t);
    expect(rows.map((r) => r.notes)).toEqual(["first press only", "under $40"]);
    expect(calls.filter((c) => c.url.includes("/wants")).length).toBe(1);
  });

  it("stores \"\" for a want with no note (Discogs omits the field or sends \"\")", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs({ wants: () => [discogsWant(1), discogsWant(2, "")] });
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect((await wantRows(t)).map((r) => r.notes)).toEqual(["", ""]);
  });

  it("updates a note that changed on discogs.com", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    let note = "first press only";
    stubDiscogs({ wants: () => [discogsWant(1, note)] });
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    note = "any pressing, under $40";
    const result = await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect(result.wantDiff).toEqual({ added: 0, removed: 0, updated: 1 });
    expect((await wantRows(t))[0].notes).toBe("any pressing, under $40");
  });

  it("clears a note that was deleted on discogs.com", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    let wants = [discogsWant(1, "first press only")];
    stubDiscogs({ wants: () => wants });
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    // Discogs now sends no `notes` at all for that want.
    wants = [discogsWant(1)];
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect((await wantRows(t))[0].notes).toBe("");
  });

  it("reads the invisible note that clearing leaves on Discogs as no note", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs({ wants: () => [discogsWant(1, "under $40")] });
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    stubDiscogs({ wants: () => [discogsWant(1, BLANK_NOTE)] });
    await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect((await wantRows(t))[0].notes).toBe("");
  });

  it("does not rewrite a legacy row (no notes field) that has no note", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await t.run(async (ctx) => {
      // A row as cached before DW-08: everything the sync writes except notes.
      const { notes: _drop, ...legacy } = toWantRow(baseWant(1));
      await ctx.db.insert("wantlist", { discogs_username: USER, ...legacy });
    });
    stubDiscogs({ wants: () => [discogsWant(1)] });
    const result = await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect(result.wantDiff).toEqual({ added: 0, removed: 0, updated: 0 });
    expect((await wantRows(t))[0].notes).toBeUndefined();
  });

  it("backfills a legacy row once Discogs has a note for it", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await t.run(async (ctx) => {
      const { notes: _drop, ...legacy } = toWantRow(baseWant(1));
      await ctx.db.insert("wantlist", { discogs_username: USER, ...legacy });
    });
    stubDiscogs({ wants: () => [discogsWant(1, "check the matrix")] });
    const result = await t.action(api.discogs.syncSelf, { sessionToken: TOKEN });
    expect(result.wantDiff.updated).toBe(1);
    expect((await wantRows(t))[0].notes).toBe("check the matrix");
  });
});

describe("blank notes", () => {
  it("never sends Discogs something it would ignore", () => {
    for (const blank of ["", " ", "\n", "\u00a0", BLANK_NOTE]) expect(noteForDiscogs(blank).trim()).not.toBe("");
    expect(noteForDiscogs(" first press\nonly ")).toBe(" first press\nonly ");
  });

  it("reads a blank or missing note as none, and leaves the rest alone", () => {
    for (const blank of ["", " \n", BLANK_NOTE, undefined, null, 3]) expect(noteFromDiscogs(blank)).toBe("");
    expect(noteFromDiscogs("under $40\nwith insert")).toBe("under $40\nwith insert");
  });
});

// ─── Privacy ───

describe("notes are the owner's only", () => {
  it("never stores a followed user's notes", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("following", {
        discogs_username: USER,
        following_username: OTHER,
        followed_at: Date.now(),
      });
    });
    stubDiscogs({ followedWants: () => [discogsWant(7, "secret from the followed user")] });
    await t.action(api.discogs.syncFollowedUser, { sessionToken: TOKEN, username: OTHER });
    const items = await t.run(async (ctx) => ctx.db.query("followed_items").collect());
    const wants = items.filter((r) => r.kind === "want");
    expect(wants.map((r) => r.release_id)).toEqual([7]);
    expect(JSON.stringify(items)).not.toContain("secret from the followed user");
    expect(items.every((r) => !("notes" in r))).toBe(true);
    // And nothing from it landed in the owner's own wantlist cache either.
    expect(await wantRows(t)).toEqual([]);
  });

  it("proxyFetchWantlist does not return notes, even for the caller's own username", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs({ wants: () => [discogsWant(1, "mine")] });
    const own = await t.action(api.discogs.proxyFetchWantlist, { sessionToken: TOKEN, username: USER });
    expect(own).toHaveLength(1);
    expect(own[0]).not.toHaveProperty("notes");
    expect(JSON.stringify(own)).not.toContain("mine");
  });

  it("a want added with no note works and carries none", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await t.mutation(api.wantlist.addItem, {
      sessionToken: TOKEN,
      release_id: 9,
      title: "T",
      artist: "A",
      year: 2000,
      cover: "c",
      label: "L",
      priority: false,
    });
    const rows = await wantRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).toBeUndefined();
    // The next sync sees "no note" as equal to this row's absence: no rewrite.
  });
});

// ─── Write ───

describe("discogs.proxyEditWantNotes", () => {
  const edit = (t: T, notes: string, releaseId = 31, username = USER) =>
    t.action(api.discogs.proxyEditWantNotes, { sessionToken: TOKEN, username, releaseId, notes });

  it("POSTs a signed JSON body to the token's own want and answers null", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const calls = stubDiscogs({});
    expect(await edit(t, "first press only")).toBeNull();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(`https://api.discogs.com/users/${USER}/wants/31`);
    expect(posts[0].signed).toBe(true);
    expect(posts[0].contentType).toBe("application/json");
    expect(JSON.parse(posts[0].body!)).toEqual({ notes: "first press only" });
  });

  it("sends an apostrophe, an accented letter and a line break intact", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const calls = stubDiscogs({});
    const note = "Don't buy the café pressing\nunder $40 only";
    await edit(t, note);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.signed).toBe(true);
    expect(JSON.parse(post.body!).notes).toBe(note);
  });

  it("clears with the invisible note, because Discogs ignores a blank one", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const calls = stubDiscogs({});
    for (const blank of ["", "  \n"]) expect(await edit(t, blank)).toBeNull();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => JSON.parse(p.body!))).toEqual([{ notes: BLANK_NOTE }, { notes: BLANK_NOTE }]);
  });

  it("throws when Discogs says OK but kept the note", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs({ edit: () => json({ id: 1, notes: "old note" }) });
    await expect(edit(t, "")).rejects.toThrow(/kept the note/);
  });

  it("accepts a clear whose reply can't be read", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs({
      edit: () => new Response(null, { status: 204, headers: { "X-Discogs-Ratelimit-Remaining": "60" } }),
    });
    expect(await edit(t, "")).toBeNull();
  });

  it("ignores the client-supplied username and uses the token's own", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const calls = stubDiscogs({});
    await edit(t, "x", 31, OTHER);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe(`https://api.discogs.com/users/${USER}/wants/31`);
  });

  it("throws when Discogs refuses", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    stubDiscogs({ edit: () => json({ message: "Release not found." }, 404) });
    await expect(edit(t, "x")).rejects.toThrow(/\(404\)/);
  });

  it("rejects a bad session token without calling Discogs", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const calls = stubDiscogs({});
    await expect(
      t.action(api.discogs.proxyEditWantNotes, { sessionToken: "nope", username: USER, releaseId: 1, notes: "x" })
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("wantlist.updateNotes", () => {
  const insertWant = (t: T, username: string, id: number, notes?: string) =>
    t.run(async (ctx) => {
      await ctx.db.insert("wantlist", { discogs_username: username, ...toWantRow(baseWant(id)), notes });
    });

  it("patches the caller's own row and answers null", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await insertWant(t, USER, 1, "old");
    expect(await t.mutation(api.wantlist.updateNotes, { sessionToken: TOKEN, release_id: 1, notes: "new" })).toBeNull();
    expect((await wantRows(t))[0].notes).toBe("new");
  });

  it("stores \"\" to clear", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await insertWant(t, USER, 1, "old");
    await t.mutation(api.wantlist.updateNotes, { sessionToken: TOKEN, release_id: 1, notes: "" });
    expect((await wantRows(t))[0].notes).toBe("");
  });

  it("does nothing, and answers null, when there is no row", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    expect(await t.mutation(api.wantlist.updateNotes, { sessionToken: TOKEN, release_id: 404, notes: "x" })).toBeNull();
    expect(await wantRows(t)).toEqual([]);
  });

  it("cannot touch another user's row", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await insertWant(t, OTHER, 1, "theirs");
    // The caller has no row for release 1, the other user does.
    expect(await t.mutation(api.wantlist.updateNotes, { sessionToken: TOKEN, release_id: 1, notes: "mine now" })).toBeNull();
    expect((await wantRows(t, OTHER))[0].notes).toBe("theirs");
    expect(await wantRows(t, USER)).toEqual([]);
  });

  it("leaves the other user's row alone when both own the release", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await insertWant(t, USER, 1, "mine");
    await insertWant(t, OTHER, 1, "theirs");
    await t.mutation(api.wantlist.updateNotes, { sessionToken: TOKEN, release_id: 1, notes: "edited" });
    expect((await wantRows(t, USER))[0].notes).toBe("edited");
    expect((await wantRows(t, OTHER))[0].notes).toBe("theirs");
  });

  it("rejects a bad session token", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await expect(
      t.mutation(api.wantlist.updateNotes, { sessionToken: "nope", release_id: 1, notes: "x" })
    ).rejects.toThrow();
  });
});
