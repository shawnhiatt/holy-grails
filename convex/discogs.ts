"use node";

import { v } from "convex/values";
import { action, internalAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import crypto from "crypto";
import { isBlankNote, noteForDiscogs, noteFromDiscogs } from "./wantNote";
import { MARKET_STALE_MS, MARKET_WANTED_STALE_MS, MARKET_BATCH_SIZE, MARKET_CURRENCY } from "./marketValue";
import {
  albumSignature,
  collectionSyncKeying,
  everyCopyEnabled,
  syncCacheInChunks,
  toCollectionRow,
  toWantRow,
  wantSignature,
} from "./cacheRows";
import { isDiscogsUnauthorized, resolveUserProfileFetch } from "./userProfileOutcome";
import { USER_AGENT } from "./userAgent";

// ─── Config ───

const BASE = "https://api.discogs.com";

function getConsumerKey(): string {
  const k = process.env.DISCOGS_CONSUMER_KEY;
  if (!k) throw new Error("DISCOGS_CONSUMER_KEY env var not set");
  return k;
}

function getConsumerSecret(): string {
  const s = process.env.DISCOGS_CONSUMER_SECRET;
  if (!s) throw new Error("DISCOGS_CONSUMER_SECRET env var not set");
  return s;
}

// ─── HMAC-SHA1 OAuth 1.0a signing ───

// RFC 3986 percent-encoding, which OAuth 1.0a requires. encodeURIComponent
// leaves !'()* bare, so a search for "Don't" would sign differently from how
// Discogs re-encodes it.
function percentEncode(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

// The URL's query parameters MUST go
// into the signature base string (OAuth 1.0a §3.4.1.3). They used to be left
// out, and Discogs does not reject a bad signature: it quietly serves the
// request as anonymous — 200, but /database/search then returns "" for every
// thumb and cover_image and no user_data, which is why Look It Up showed
// placeholder art. Pinned by searchImages.test.ts.
function buildOAuthHeader(
  method: string,
  url: string,
  accessToken: string,
  tokenSecret: string,
  extraParams?: Record<string, string>
): string {
  const consumerKey = getConsumerKey();
  const consumerSecret = getConsumerSecret();
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomUUID().replace(/-/g, "");

  const params: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: timestamp,
    oauth_token: accessToken,
    oauth_version: "1.0",
    ...extraParams,
  };

  // Signature base string per OAuth 1.0a spec: the oauth_* params plus every
  // query parameter, encoded, then sorted by encoded key and value.
  const [baseUrl, query = ""] = url.split("?");
  const signed: [string, string][] = Object.entries(params);
  new URLSearchParams(query).forEach((val, k) => signed.push([k, val]));
  const sortedParams = signed
    .map(([k, val]) => [percentEncode(k), percentEncode(val)])
    .sort(([ak, av], [bk, bv]) =>
      ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0
    )
    .map(([k, val]) => `${k}=${val}`)
    .join("&");

  const baseString = [
    method.toUpperCase(),
    percentEncode(baseUrl),
    percentEncode(sortedParams),
  ].join("&");

  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  const signature = crypto
    .createHmac("sha1", signingKey)
    .update(baseString)
    .digest("base64");

  params.oauth_signature = signature;

  return (
    "OAuth " +
    Object.entries(params)
      .map(([k, val]) => `${k}="${percentEncode(val)}"`)
      .join(", ")
  );
}

// Retry budget for 429 rate-limit responses. The OAuth header is rebuilt on
// every attempt — signatures embed a timestamp and nonce, so a reused header
// would be rejected.
const RATE_LIMIT_MAX_RETRIES = 2;

// Discogs answers 500/502/503/504 under load, usually for a moment. A GET is
// safe to repeat, so it gets ONE more try after a short wait (also on a thrown
// network error). A write never retries: if the first POST reached Discogs and
// only the reply was lost, a second one could apply the change twice.
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);
const SERVER_ERROR_RETRY_DELAY_MS = 2000;

// Discogs' rate window is 60 seconds. If the last response that told us the
// budget is older than that, the real budget has refilled and the number we
// are holding is history.
const RATE_WINDOW_MS = 60_000;

/**
 * A Discogs response that wasn't OK, carrying the HTTP status as a number so
 * callers can branch on `status === 403` instead of looking for "403" in the
 * message text (audit I-08). The message keeps the old "(403)" wording, so
 * logs read the same.
 */
export class DiscogsHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "DiscogsHttpError";
    this.status = status;
  }
}

/** True when `e` is a Discogs HTTP error with exactly this status. */
function hasStatus(e: unknown, status: number): boolean {
  return e instanceof DiscogsHttpError && e.status === status;
}

// Adaptive throttle driven by the X-Discogs-Ratelimit-Remaining header
// (60 req/min rolling window, authenticated). Requests run at full speed
// while there's headroom and back off progressively as the budget drains —
// replacing the old fixed 1.1 s sleep between paginated requests, which made
// large syncs several times slower than necessary. Module state is shared
// across concurrent actions in the same runtime, so parallel loops (own sync
// + following feed) self-regulate against the same budget. The 429 retry
// below remains as the backstop.
//
// One counter for every token is deliberate (bug hunt M3). Discogs documents
// its limit as per source IP, and production logs agreed it is not per token:
// a single token reported several independent counts at once, one per Convex
// server its calls happened to run on. A counter keyed by token would track
// the wrong thing; this one follows the budget of the server it runs on.
let rateLimitRemaining = 60;
// When `rateLimitRemaining` was last set. Without it a low number stuck
// around until the next response, so the first call after a quiet spell could
// sleep up to 5 s for a budget that had already refilled (audit I-05).
let rateLimitSetAt = 0;

function setRateLimitRemaining(n: number): void {
  rateLimitRemaining = n;
  rateLimitSetAt = Date.now();
}

function currentRateLimitRemaining(): number {
  return Date.now() - rateLimitSetAt > RATE_WINDOW_MS ? 60 : rateLimitRemaining;
}

/**
 * Log the body of a 401 so a signing bug can be told from a revoked token
 * (after Dec 1, 2026 Discogs answers a badly signed request with 401 instead
 * of serving it anonymously). Only the response body is logged: the request
 * carries the OAuth signature and token, so neither it nor its headers are
 * ever printed, and the URL's query string is dropped.
 */
async function logUnauthorized(method: string, url: string, res: Response): Promise<void> {
  let body = "";
  try {
    body = (await res.clone().text()).slice(0, 500);
  } catch {
    // Body unreadable — the status line below is still worth having.
  }
  console.warn(
    `[Discogs] 401 on ${method} ${url.split("?")[0]} — response body: ${body || "(empty)"}`
  );
}

async function discogsFetch(
  method: string,
  url: string,
  accessToken: string,
  tokenSecret: string,
  body?: string
): Promise<Response> {
  const canRetryServerError = method === "GET";
  let rateLimitAttempts = 0;
  let serverErrorRetried = false;
  for (;;) {
    const remaining = currentRateLimitRemaining();
    if (remaining <= 3) await sleep(5000);
    else if (remaining <= 8) await sleep(1500);
    else if (remaining <= 15) await sleep(400);
    const headers: Record<string, string> = {
      Authorization: buildOAuthHeader(method, url, accessToken, tokenSecret),
      "User-Agent": USER_AGENT,
    };
    if (body) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body });
    } catch (e) {
      // A thrown fetch is a network failure — no response at all.
      if (!canRetryServerError || serverErrorRetried) throw e;
      serverErrorRetried = true;
      console.warn(`[Discogs] Network error on ${method} ${url.split("?")[0]} — retrying in ${SERVER_ERROR_RETRY_DELAY_MS}ms`);
      await sleep(SERVER_ERROR_RETRY_DELAY_MS);
      continue;
    }
    const headerRemaining = Number(res.headers.get("X-Discogs-Ratelimit-Remaining"));
    if (Number.isFinite(headerRemaining)) setRateLimitRemaining(headerRemaining);
    if (res.status === 401) await logUnauthorized(method, url, res);
    if (canRetryServerError && !serverErrorRetried && RETRYABLE_STATUSES.has(res.status)) {
      serverErrorRetried = true;
      console.warn(
        `[Discogs] ${res.status} on GET ${url.split("?")[0]} — retrying in ${SERVER_ERROR_RETRY_DELAY_MS}ms`
      );
      await sleep(SERVER_ERROR_RETRY_DELAY_MS);
      continue;
    }
    if (res.status !== 429 || rateLimitAttempts >= RATE_LIMIT_MAX_RETRIES) return res;
    setRateLimitRemaining(0);
    const retryAfter = Number(res.headers.get("Retry-After"));
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter, 60) * 1000
        : 5000 * (rateLimitAttempts + 1);
    rateLimitAttempts++;
    console.warn(
      `[Discogs] 429 rate limited — retrying in ${waitMs}ms (attempt ${rateLimitAttempts}/${RATE_LIMIT_MAX_RETRIES})`
    );
    await sleep(waitMs);
  }
}

/**
 * The release's PRIMARY image, in the large form (~600px, `q:90`) — the same
 * family of URL the sync stores from the collection endpoint's `cover_image`.
 * `images[0]` is not always the primary one (Discogs lists images in upload
 * order). Discogs image URLs are signed, so a size can't be rewritten in the
 * string; this picks the right image rather than resizing one. Falls back to
 * the first image with a URL when none is marked primary.
 */
export function primaryImageUrl(
  images: { type?: string; uri?: string }[] | undefined
): string {
  if (!images?.length) return "";
  const primary = images.find((i) => i.type === "primary" && i.uri);
  return primary?.uri || images.find((i) => i.uri)?.uri || "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Data transformation (ported from discogs-api.ts) ───

interface DiscogsRelease {
  id: number;
  instance_id: number;
  folder_id: number;
  /** The user's own 1–5 star rating. 0 means UNRATED, not zero stars. */
  rating: number;
  basic_information: {
    id: number;
    master_id?: number;
    title: string;
    year: number;
    artists: { id?: number; name: string; anv: string }[];
    labels: { name: string; catno: string }[];
    formats: { name: string; qty: string; descriptions?: string[] }[];
    genres?: string[];
    styles?: string[];
    cover_image: string;
    thumb: string;
  };
  notes?: { field_id: number; value: string }[];
  date_added: string;
}

interface CollectionPage {
  pagination: { pages: number; page: number; items: number };
  releases: DiscogsRelease[];
}

interface DiscogsWant {
  id: number;
  /** The owner's private note. Plain string; "" or absent when none. */
  notes?: string;
  basic_information: {
    id: number;
    master_id?: number;
    title: string;
    year: number;
    artists: { id?: number; name: string; anv: string }[];
    labels: { name: string; catno: string }[];
    formats?: { name: string; qty: string; descriptions?: string[] }[];
    genres?: string[];
    styles?: string[];
    cover_image: string;
    thumb: string;
  };
  date_added: string;
}

interface WantPage {
  pagination: { pages: number; page: number; items: number };
  wants: DiscogsWant[];
}

interface DiscogsCustomField {
  id: number;
  name: string;
  type: string;
  options?: string[];
  public: boolean;
}

interface FieldMap {
  mediaConditionId: number | null;
  sleeveConditionId: number | null;
  notesId: number | null;
  otherFields: Map<number, { name: string; type: string; options?: string[] }>;
}

function formatArtistName(name: string): string {
  return name.replace(/\s*\(\d+\)\s*$/, "");
}

function buildFieldMap(fields: DiscogsCustomField[]): FieldMap {
  const result: FieldMap = {
    mediaConditionId: null,
    sleeveConditionId: null,
    notesId: null,
    otherFields: new Map(),
  };
  for (const f of fields) {
    const lower = f.name.toLowerCase().trim();
    if (lower === "media condition" || lower === "media") {
      result.mediaConditionId = f.id;
    } else if (lower === "sleeve condition" || lower === "sleeve") {
      result.sleeveConditionId = f.id;
    } else if (lower === "notes") {
      result.notesId = f.id;
    } else {
      result.otherFields.set(f.id, { name: f.name, type: f.type, options: f.options });
    }
  }
  return result;
}

function folderName(
  folderId: number,
  folderMap: Map<number, string>
): string {
  return folderMap.get(folderId) || "Uncategorized";
}

// Album shape returned by proxy actions (matches discogs-api.ts Album minus purgeTag/discogsUrl)
interface ProxyAlbum {
  id: string;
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
  /** Discogs genres/styles, straight off basic_information. Omitted when empty
   *  so a row synced before this change is indistinguishable from a release
   *  Discogs has no genre data for. */
  genres?: string[];
  styles?: string[];
  /** The user's 1–5 star rating. Omitted when Discogs returns 0 (= unrated). */
  rating?: number;
  /** Total disc/media count summed across formats (a 2×LP reads 2). */
  discCount?: number;
  /** Discogs artist ids — exact matching without the " (2)" suffix dance. */
  artistIds?: number[];
  discogsUrl: string;
}

/** Flatten Discogs `formats[]` into the app's single format string: each
 *  format's name + descriptions joined by ", ", the formats themselves joined
 *  by "; ". Shared by collection and wantlist mapping. Empty → "". */
function flattenFormats(
  formats: { name: string; descriptions?: string[] }[] | undefined
): string {
  const parts: string[] = [];
  for (const fmt of formats || []) {
    parts.push([fmt.name, ...(fmt.descriptions || [])].filter(Boolean).join(", "));
  }
  return parts.join("; ");
}

/** Sum `formats[].qty` into a disc count. Discogs sends qty as a string and
 *  omits it on some releases; anything unparseable counts as 1 disc so a
 *  single LP never reads as 0. Returns undefined for an empty formats array —
 *  "we don't know", not "zero discs". */
function discCountOf(
  formats: { qty?: string }[] | undefined
): number | undefined {
  if (!formats || formats.length === 0) return undefined;
  let total = 0;
  for (const fmt of formats) {
    const n = parseInt(fmt.qty ?? "", 10);
    total += Number.isFinite(n) && n > 0 ? n : 1;
  }
  return total;
}

/** Discogs artist ids, deduped and stripped of missing/zero ids. Undefined
 *  when none survive so the field stays absent rather than an empty array. */
function artistIdsOf(
  artists: { id?: number }[] | undefined
): number[] | undefined {
  const ids = [
    ...new Set((artists || []).map((a) => a.id).filter((id): id is number => !!id)),
  ];
  return ids.length > 0 ? ids : undefined;
}

/** Discogs sends `rating: 0` for an UNRATED release — the same trap as year 0.
 *  Normalize it away at the boundary so nothing downstream has to know. */
function ratingOf(rating: number | undefined): number | undefined {
  return rating && rating > 0 ? rating : undefined;
}

/** Non-empty string array, or undefined. Keeps genres/styles absent rather
 *  than empty so "not synced yet" and "no data" read the same downstream. */
function tagListOf(list: string[] | undefined): string[] | undefined {
  const clean = (list || []).filter((s) => !!s);
  return clean.length > 0 ? clean : undefined;
}

function mapRelease(
  r: DiscogsRelease,
  folderMap: Map<number, string>,
  fieldMap: FieldMap
): ProxyAlbum {
  const bi = r.basic_information;
  const artist = bi.artists
    .map((a) => formatArtistName(a.anv || a.name))
    .join(", ");
  const label = bi.labels?.[0]?.name || "Unknown";
  const catno = bi.labels?.[0]?.catno || "";

  const noteValues: string[] = [];
  const mediaCondition: string[] = [];
  const sleeveCondition: string[] = [];
  const customFields: { name: string; value: string; fieldId: number; type: string; options?: string[] }[] = [];

  for (const n of r.notes || []) {
    if (!n.value) continue;
    if (
      fieldMap.mediaConditionId != null &&
      n.field_id === fieldMap.mediaConditionId
    ) {
      mediaCondition.push(n.value);
    } else if (
      fieldMap.sleeveConditionId != null &&
      n.field_id === fieldMap.sleeveConditionId
    ) {
      sleeveCondition.push(n.value);
    } else if (
      fieldMap.notesId != null &&
      n.field_id === fieldMap.notesId
    ) {
      noteValues.push(n.value);
    } else {
      const customField = fieldMap.otherFields.get(n.field_id);
      if (customField) {
        customFields.push({
          name: customField.name,
          value: n.value,
          fieldId: n.field_id,
          type: customField.type,
          ...(customField.options && { options: customField.options }),
        });
      } else {
        noteValues.push(n.value);
      }
    }
  }

  // Include all defined custom fields (even unset ones) so they're available in edit mode
  const setFieldIds = new Set(customFields.map(cf => cf.fieldId));
  for (const [fieldId, fieldInfo] of fieldMap.otherFields) {
    if (!setFieldIds.has(fieldId)) {
      customFields.push({
        name: fieldInfo.name,
        value: "",
        fieldId,
        type: fieldInfo.type,
        ...(fieldInfo.options && { options: fieldInfo.options }),
      });
    }
  }

  return {
    id: String(bi.id),
    release_id: bi.id,
    master_id: bi.master_id || undefined,
    instance_id: r.instance_id,
    folder_id: r.folder_id,
    title: bi.title,
    artist,
    year: bi.year || 0,
    thumb: bi.thumb || "",
    cover: bi.cover_image || bi.thumb || "",
    folder: folderName(r.folder_id, folderMap),
    label,
    catalogNumber: catno,
    // Raw flattened Discogs format string. No "Vinyl" fallback — the old
    // fallback existed to survive the vinyl-only filter; with all formats
    // stored, an empty format must stay empty (classified "Other"), not lie.
    format: flattenFormats(bi.formats),
    mediaCondition: mediaCondition.join(" · "),
    sleeveCondition: sleeveCondition.join(" · "),
    notes: noteValues.join(" · "),
    customFields: customFields.length > 0 ? customFields : undefined,
    dateAdded: r.date_added ? r.date_added.split("T")[0] : "",
    genres: tagListOf(bi.genres),
    styles: tagListOf(bi.styles),
    rating: ratingOf(r.rating),
    discCount: discCountOf(bi.formats),
    artistIds: artistIdsOf(bi.artists),
    discogsUrl: `https://www.discogs.com/release/${bi.id}`,
  };
}

function parseCurrencyString(raw: unknown): number {
  const cleaned = String(raw ?? "").replace(/[^0-9.-]/g, "");
  return parseFloat(cleaned);
}

// ─── Shared fetch helpers ───

interface FolderInfo {
  id: number;
  name: string;
  count: number;
}

/**
 * The page count and item list of a paginated Discogs response, or a thrown
 * error if either is missing. A 200 without a usable `pagination.pages` used
 * to end the loop after that page (`page <= undefined` is false), and the sync
 * then treated everything on later pages as removed. Failing the sync keeps
 * the cache as it was.
 */
function readDiscogsPage<T>(data: unknown, listKey: string, context: string): { pages: number; items: T[] } {
  const body = data as { pagination?: { pages?: unknown }; [key: string]: unknown } | null;
  const pages = body?.pagination?.pages;
  const items = body?.[listKey];
  if (typeof pages !== "number" || !Number.isFinite(pages) || pages < 0 || !Array.isArray(items)) {
    throw new Error(`Unexpected Discogs page shape for ${context}`);
  }
  return { pages, items: items as T[] };
}

async function fetchFolderMapInternal(
  username: string,
  accessToken: string,
  tokenSecret: string
): Promise<{ map: Map<number, string>; list: FolderInfo[] }> {
  const url = `${BASE}/users/${encodeURIComponent(username)}/collection/folders`;
  const res = await discogsFetch("GET", url, accessToken, tokenSecret);
  if (!res.ok)
    throw new Error(`Failed to fetch folders (${res.status})`);
  const data = await res.json();
  const map = new Map<number, string>();
  const list: FolderInfo[] = [];
  for (const f of data.folders || []) {
    map.set(f.id, f.name);
    list.push({ id: f.id, name: f.name, count: f.count || 0 });
  }
  return { map, list };
}

async function fetchCustomFieldsInternal(
  username: string,
  accessToken: string,
  tokenSecret: string
): Promise<DiscogsCustomField[]> {
  const url = `${BASE}/users/${encodeURIComponent(username)}/collection/fields`;
  const res = await discogsFetch("GET", url, accessToken, tokenSecret);
  if (!res.ok) {
    console.warn(`[Discogs] Failed to fetch custom fields (${res.status})`);
    return [];
  }
  const data = await res.json();
  return (data.fields || []) as DiscogsCustomField[];
}

interface Creds {
  username: string;
  access_token: string;
  token_secret: string;
}

/**
 * Fetch a user's full collection (paginated, per-folder for folder_id
 * fidelity). Used by the server-side sync loops (syncSelf, syncFollowedUser).
 * Pacing is handled by the adaptive throttle in discogsFetch.
 */
async function fetchCollectionInternal(
  creds: Creds,
  username: string,
  skipPrivateFields: boolean,
  onProgress?: (fetched: number, total: number) => Promise<void>
): Promise<{ albums: ProxyAlbum[]; folders: FolderInfo[]; forbidden: boolean }> {
  const folderResult: { map: Map<number, string>; list: FolderInfo[] } = skipPrivateFields
    ? { map: new Map<number, string>(), list: [] }
    : await fetchFolderMapInternal(
        username,
        creds.access_token,
        creds.token_secret
      );
  const folderMap: Map<number, string> = folderResult.map;
  const fields = skipPrivateFields
    ? []
    : await fetchCustomFieldsInternal(
        username,
        creds.access_token,
        creds.token_secret
      );
  const fieldMap = buildFieldMap(fields);

  const albums: ProxyAlbum[] = [];

  // Discogs does not return folder_id on releases fetched from folder 0 (All).
  // Fetch from each real folder individually so we know the folder assignment.
  // When skipPrivateFields is true (followed users), fall back to folder 0.
  const folderIds = skipPrivateFields
    ? [0]
    : Array.from(folderMap.keys()).filter((id) => id !== 0);

  // Total instances across real folders — drives sync progress reporting.
  let totalItems = folderResult.list
    .filter((f) => f.id !== 0)
    .reduce((sum, f) => sum + f.count, 0);

  // A private/forbidden own collection returns 403 on the per-folder releases
  // endpoint (folder metadata reads fine — that's why we still have the folder
  // list). Rather than aborting the whole sync, flag it and let syncSelf skip
  // the collection write (preserving any cache) while the wantlist still syncs.
  let forbidden = false;

  for (const folderId of folderIds) {
    if (forbidden) break;
    let page = 1;
    let totalPages = 1;

    while (page <= totalPages) {
      const url = `${BASE}/users/${encodeURIComponent(username)}/collection/folders/${folderId}/releases?per_page=100&page=${page}&sort=artist&sort_order=asc`;
      const res = await discogsFetch(
        "GET",
        url,
        creds.access_token,
        creds.token_secret
      );
      if (!res.ok) {
        if (res.status === 403 && !skipPrivateFields) {
          console.warn(
            `[Discogs] Collection folder ${folderId} returned 403 for @${username} — collection is private/forbidden; skipping collection sync`
          );
          forbidden = true;
          break;
        }
        throw new DiscogsHttpError(
          `Failed to fetch collection folder ${folderId} page ${page} (${res.status})`,
          res.status
        );
      }
      const data: CollectionPage = await res.json();
      const { pages, items: releases } = readDiscogsPage<DiscogsRelease>(
        data,
        "releases",
        `collection folder ${folderId} page ${page}`
      );
      totalPages = pages;
      if (skipPrivateFields && page === 1) totalItems = data.pagination.items;

      for (const r of releases) {
        // Inject folder_id from the folder we're fetching — Discogs omits it
        r.folder_id = folderId;
        albums.push(mapRelease(r, folderMap, fieldMap));
      }
      if (onProgress) await onProgress(albums.length, totalItems);
      page++;
    }
  }

  // Every copy (DW-04): no dedupe here any more. Each caller decides — syncSelf
  // keeps every copy with HG_EVERY_COPY on, otherwise one copy per release
  // with the sticky rule (cacheRows.collectionSyncKeying), and
  // syncFollowedUser keeps one row per release (friends see releases).

  // Build rich folder list for client — "All" is a virtual folder (id 0)
  const folderObjects: FolderInfo[] = folderResult.list.length > 0
    ? folderResult.list
    : [{ id: 0, name: "All", count: countReleases(albums) }];

  return { albums, folders: folderObjects, forbidden };
}

/** Distinct releases among fetched copies — what the pre-DW-04 dedupe left. */
function countReleases(albums: { release_id: number }[]): number {
  return new Set(albums.map((a) => a.release_id)).size;
}

/** One row per release, first copy met — the followed-user view (DW-04 Q2:
 *  friends' collections stay one row per release). */
function onePerRelease<T extends { release_id: number }>(albums: T[]): T[] {
  const seen = new Set<number>();
  return albums.filter((a) => (seen.has(a.release_id) ? false : (seen.add(a.release_id), true)));
}

interface ProxyWant {
  id: string;
  release_id: number;
  master_id?: number;
  title: string;
  artist: string;
  year: number;
  thumb: string;
  cover: string;
  label: string;
  format: string;
  /** Same free-data fields as ProxyAlbum. A want has no user rating —
   *  Discogs only rates owned copies — so `rating` is deliberately absent. */
  genres?: string[];
  styles?: string[];
  discCount?: number;
  artistIds?: number[];
  /** Discogs `date_added`, normalized to "YYYY-MM-DD" to match the shape the
   *  collection stores, so one parser reads both. */
  dateAdded?: string;
  /** The owner's private note. Set ONLY when fetchWantlistInternal is asked
   *  for it (the signed-in user's own sync) — absent everywhere else. */
  notes?: string;
  priority: boolean;
}

/**
 * Fetch a user's full wantlist (paginated). Shared by proxyFetchWantlist, the
 * followed-user sync and the server-side own-sync loop.
 *
 * `includeNotes` is the owner-only switch for Discogs' private want notes
 * (DW-08). It is off by default and only `syncSelf` turns it on, so a note
 * can't reach proxyFetchWantlist's caller, followed_items or anything built
 * from a followed user's wantlist.
 */
async function fetchWantlistInternal(
  creds: Creds,
  username: string,
  onProgress?: (fetched: number, total: number) => Promise<void>,
  includeNotes = false
): Promise<ProxyWant[]> {
  const wants: ProxyWant[] = [];
  let page = 1;
  let totalPages = 1;
  let totalItems = 0;

  while (page <= totalPages) {
    const url = `${BASE}/users/${encodeURIComponent(username)}/wants?per_page=100&page=${page}`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok)
      throw new DiscogsHttpError(
        `Failed to fetch wantlist page ${page} (${res.status})`,
        res.status
      );
    const data: WantPage = await res.json();
    const { pages, items: pageWants } = readDiscogsPage<DiscogsWant>(data, "wants", `wantlist page ${page}`);
    totalPages = pages;
    if (page === 1) totalItems = data.pagination.items;

    for (const w of pageWants) {
      const bi = w.basic_information;
      const artist = bi.artists
        .map((a) => formatArtistName(a.anv || a.name))
        .join(", ");
      wants.push({
        id: `w-${bi.id}`,
        release_id: bi.id,
        master_id: bi.master_id || undefined,
        title: bi.title,
        artist,
        year: bi.year || 0,
        thumb: bi.thumb || "",
        cover: bi.cover_image || bi.thumb || "",
        label: bi.labels?.[0]?.name || "Unknown",
        format: flattenFormats(bi.formats),
        genres: tagListOf(bi.genres),
        styles: tagListOf(bi.styles),
        discCount: discCountOf(bi.formats),
        artistIds: artistIdsOf(bi.artists),
        dateAdded: w.date_added ? w.date_added.split("T")[0] : undefined,
        // "" when there is no note (or the field is missing): the cache write
        // has to carry a value to clear one deleted on discogs.com.
        ...(includeNotes && username.toLowerCase() === creds.username.toLowerCase()
          ? { notes: noteFromDiscogs(w.notes) }
          : {}),
        priority: false,
      });
    }
    if (onProgress) await onProgress(wants.length, totalItems);
    page++;
  }

  return wants;
}

/**
 * Fetch a user's profile, including the raw num_collection / num_wantlist
 * instance counts used by the change-detection probe.
 */
async function fetchProfileInternal(creds: Creds, username: string) {
  const url = `${BASE}/users/${encodeURIComponent(username)}`;
  const res = await discogsFetch(
    "GET",
    url,
    creds.access_token,
    creds.token_secret
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch user profile (${res.status})`);
  }
  const data = await res.json();
  return {
    username: data.username as string,
    avatar: (data.avatar_url as string) || "",
    profile: (data.profile as string) || "",
    location: (data.location as string) || "",
    registered: (data.registered as string) || "",
    buyerRating: (data.buyer_rating as number) || 0,
    buyerRatingStars: (data.buyer_rating_stars as number) || 0,
    sellerRating: (data.seller_rating as number) || 0,
    sellerRatingStars: (data.seller_rating_stars as number) || 0,
    releasesContributed: (data.releases_contributed as number) || 0,
    releasesRated: (data.releases_rated as number) || 0,
    numLists: (data.num_lists as number) || 0,
    rank: (data.rank as number) || 0,
    num_collection: (data.num_collection as number) ?? 0,
    num_wantlist: (data.num_wantlist as number) ?? 0,
  };
}

/** Fetch the authenticated user's collection value. */
async function fetchCollectionValueInternal(creds: Creds): Promise<{
  minimum: number;
  median: number;
  maximum: number;
  currency: string;
  fetchedAt: number;
}> {
  const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/value`;
  const res = await discogsFetch(
    "GET",
    url,
    creds.access_token,
    creds.token_secret
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to fetch collection value (${res.status})${body ? ": " + body : ""}`
    );
  }
  const data = await res.json();
  const minimum = parseCurrencyString(data.minimum);
  const median = parseCurrencyString(data.median);
  const maximum = parseCurrencyString(data.maximum);

  if (!isFinite(minimum) || !isFinite(median) || !isFinite(maximum)) {
    throw new Error(
      `Collection value fields are not finite numbers — response may have changed shape.`
    );
  }

  return {
    minimum,
    median,
    maximum,
    currency: (data.currency as string) || "USD",
    fetchedAt: Date.now(),
  };
}

// ─── Public actions ───

// 1. Fetch identity (username)
export const proxyFetchIdentity = action({
  args: { sessionToken: v.string() },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/oauth/identity`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Discogs auth failed (${res.status}): ${body || "Check your token"}`
      );
    }
    const data = await res.json();
    return { username: data.username as string };
  },
});

// 2. Fetch user profile
export const proxyFetchUserProfile = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    /** Opt-in (WO-07). When true, a Discogs 404 RETURNS `notFound: true` (with
     *  the otherwise-empty profile shape) instead of throwing "not found on
     *  Discogs." — prod redacts thrown text to "Server Error", so a client
     *  can't read it. Off by default on purpose: the PWA's Follow flow treats
     *  a resolved profile as proof the user exists, so returning for a 404
     *  without being asked would "follow" a mistyped username (bug H2). */
    errorsAsValues: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(args.username)}`;

    // Only a fetch-layer exception (a genuine network failure — the
    // discogsFetch call itself throwing) may take the degraded path below.
    // Any HTTP response, including error statuses, is handled outside this
    // try/catch so a real Discogs error (404/500/503/403/429) always throws
    // instead of being reported as success. See userProfileOutcome.ts.
    let res: Response;
    try {
      res = await discogsFetch(
        "GET",
        url,
        creds.access_token,
        creds.token_secret
      );
    } catch (err) {
      console.warn(
        "[Discogs] Profile fetch skipped (network unavailable)",
        err
      );
      return {
        username: args.username,
        avatar: "",
        profile: "",
        location: "",
        registered: "",
        buyerRating: 0,
        buyerRatingStars: 0,
        sellerRating: 0,
        sellerRatingStars: 0,
        releasesContributed: 0,
        releasesRated: 0,
        numLists: 0,
        rank: 0,
        degraded: true,
        notFound: false,
      };
    }

    const outcome = resolveUserProfileFetch(res.status, res.ok, args.username);
    if (outcome.kind === "not_found" && args.errorsAsValues) {
      return {
        username: args.username,
        avatar: "",
        profile: "",
        location: "",
        registered: "",
        buyerRating: 0,
        buyerRatingStars: 0,
        sellerRating: 0,
        sellerRatingStars: 0,
        releasesContributed: 0,
        releasesRated: 0,
        numLists: 0,
        rank: 0,
        degraded: false,
        notFound: true,
      };
    }
    if (outcome.kind !== "ok") {
      throw new Error(outcome.message);
    }

    const data = await res.json();
    return {
      username: data.username as string,
      avatar: (data.avatar_url as string) || "",
      profile: (data.profile as string) || "",
      location: (data.location as string) || "",
      registered: (data.registered as string) || "",
      buyerRating: (data.buyer_rating as number) || 0,
      buyerRatingStars: (data.buyer_rating_stars as number) || 0,
      sellerRating: (data.seller_rating as number) || 0,
      sellerRatingStars: (data.seller_rating_stars as number) || 0,
      releasesContributed: (data.releases_contributed as number) || 0,
      releasesRated: (data.releases_rated as number) || 0,
      numLists: (data.num_lists as number) || 0,
      rank: (data.rank as number) || 0,
      degraded: false,
      notFound: false,
    };
  },
});

// 2b. Lightweight change-detection probe.
// Returns the raw Discogs instance counts for the authenticated user's own
// collection and wantlist from a single profile request. The client compares
// these against the counts stored at the last sync to decide whether a real
// sync is needed — turning the common "nothing changed" case into one cheap
// request instead of a full paginated fetch. Self-operation: counts always come
// from the authenticated user, so the client-supplied username is ignored.
export const proxyFetchSyncSignals = action({
  args: { sessionToken: v.string(), username: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ num_collection: number; num_wantlist: number } | null> => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}`;
    try {
      const res = await discogsFetch(
        "GET",
        url,
        creds.access_token,
        creds.token_secret
      );
      if (!res.ok) return null;
      const data = await res.json();
      return {
        num_collection: (data.num_collection as number) ?? 0,
        num_wantlist: (data.num_wantlist as number) ?? 0,
      };
    } catch (err) {
      // Network failure or rate limit — treat as "unknown", caller will sync.
      console.warn("[Discogs] Sync signals probe failed:", err);
      return null;
    }
  },
});

// 4. Fetch wantlist (paginated)
export const proxyFetchWantlist = action({
  args: { sessionToken: v.string(), username: v.string() },
  handler: async (ctx, args): Promise<ProxyWant[]> => {
    const creds: Creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    return await fetchWantlistInternal(creds, args.username);
  },
});

// 5. Fetch collection value
export const proxyFetchCollectionValue = action({
  args: { sessionToken: v.string(), username: v.string() },
  handler: async (
    ctx,
    args
  ): Promise<{
    minimum: number;
    median: number;
    maximum: number;
    currency: string;
    fetchedAt: number;
  }> => {
    const creds: Creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    return await fetchCollectionValueInternal(creds);
  },
});

// 6. Server-side sync loop — the whole collection/wantlist sync runs inside
// this single action. Pages are fetched with the adaptive throttle, results
// are written straight to the Convex cache (no round trip through the
// client), and per-page progress lands in the sync_status table the client
// subscribes to. The client receives the fresh data reactively through its
// existing collection/wantlist cache subscriptions.
export const syncSelf = action({
  args: {
    sessionToken: v.string(),
    /** Opt-in (WO-07). When true, a Discogs 401 (revoked or expired OAuth
     *  token) RETURNS an empty result with `needsReconnect: true` instead of
     *  throwing "Failed to fetch folders (401)" — prod redacts thrown text to
     *  "Server Error", so a client can't read it. Off by default: the PWA and
     *  shipped native builds treat a resolved sync as a good one. */
    errorsAsValues: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    profile: {
      username: string;
      avatar: string;
      profile: string;
      location: string;
      registered: string;
      buyerRating: number;
      buyerRatingStars: number;
      sellerRating: number;
      sellerRatingStars: number;
      releasesContributed: number;
      releasesRated: number;
      numLists: number;
      rank: number;
    } | null;
    folders: FolderInfo[];
    albumCount: number;
    wantCount: number;
    collDiff: { added: number; removed: number; updated: number };
    wantDiff: { added: number; removed: number; updated: number };
    crossovers: ProxyWant[];
    collectionValue: {
      minimum: number;
      median: number;
      maximum: number;
      currency: string;
      fetchedAt: number;
    } | null;
    collectionPrivate: boolean;
    wantlistPrivate: boolean;
    /** True only when `errorsAsValues` was set and Discogs answered 401. The
     *  rest of the result is then empty and must not be read as a sync. */
    needsReconnect: boolean;
  }> => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );

    const setStatus = async (phase: string, current?: number, total?: number) => {
      try {
        await ctx.runMutation(internal.syncStatus.set, {
          username: creds.username,
          phase,
          current,
          total,
        });
      } catch {
        // Progress is best-effort — never fail the sync over it.
      }
    };

    try {
      // Profile first: enriched data for the client plus the raw
      // num_collection / num_wantlist counts the next boot probe compares.
      await setStatus("collection");
      let profile: Awaited<ReturnType<typeof fetchProfileInternal>> | null = null;
      try {
        profile = await fetchProfileInternal(creds, creds.username);
      } catch (e) {
        console.warn("[Discogs] Profile fetch failed during sync:", e);
      }

      // Collection — paginated fetch with live progress, then a single
      // server-to-server diff write. All formats are stored (the vinyl-only
      // filter was removed with the all-formats change); scope is a
      // display-only concern applied at the client derive.
      const {
        albums,
        folders,
        forbidden: collectionPrivate,
      } = await fetchCollectionInternal(
        creds,
        creds.username,
        false,
        (fetched, total) => setStatus("collection", fetched, total)
      );

      await setStatus("caching");
      // Skip the diff write entirely when the collection is private/forbidden —
      // an empty fetch would delete every cached row.
      let collDiff: { added: number; removed: number; updated: number } = {
        added: 0,
        removed: 0,
        updated: 0,
      };
      // Every copy (DW-04e): with HG_EVERY_COPY on, one cache row per copy
      // (diff keyed by instance id). Off — unset, the default — it stays the
      // sticky one copy per release. A Convex env var, so it flips and rolls
      // back without a deploy; read per sync, so a flip applies to the next.
      const everyCopyOn = everyCopyEnabled(process.env.HG_EVERY_COPY);
      const keying = collectionSyncKeying<Id<"collection">, ReturnType<typeof toCollectionRow>>(everyCopyOn);
      if (!collectionPrivate)
        collDiff = await syncCacheInChunks<Id<"collection">, ReturnType<typeof toCollectionRow>>({
          incoming: albums.map(toCollectionRow),
          keyOf: keying.keyOf,
          signatureOf: albumSignature,
          prepare: keying.prepare,
          readPage: (cursor) =>
            ctx.runQuery(internal.collection.syncSignaturesPage, {
              username: creds.username,
              cursor,
            }),
          writeChunk: (chunk) =>
            ctx.runMutation(internal.collection.applySyncChunk, {
              username: creds.username,
              byInstance: keying.byInstance,
              ...chunk,
            }),
        });

      // Wantlist — same private/forbidden handling as the collection: a
      // wantlist with "Allow others to browse my wantlist" off returns 403,
      // which must not abort the sync or wipe the cached wantlist.
      await setStatus("wantlist");
      let wants: ProxyWant[] = [];
      let wantlistPrivate = false;
      try {
        wants = await fetchWantlistInternal(
          creds,
          creds.username,
          (fetched, total) => setStatus("wantlist", fetched, total),
          true // notes are the owner's: only their own sync reads them
        );
      } catch (e: any) {
        if (hasStatus(e, 403)) {
          wantlistPrivate = true;
          console.warn(
            `[Discogs] Wantlist returned 403 for @${creds.username} — wantlist is private/forbidden; skipping wantlist sync`
          );
        } else {
          throw e;
        }
      }
      let wantDiff: { added: number; removed: number; updated: number } = {
        added: 0,
        removed: 0,
        updated: 0,
      };
      if (!wantlistPrivate)
        wantDiff = await syncCacheInChunks({
          incoming: wants.map(toWantRow),
          keyOf: (row) => row.release_id,
          signatureOf: wantSignature,
          readPage: (cursor) =>
            ctx.runQuery(internal.wantlist.syncSignaturesPage, {
              username: creds.username,
              cursor,
            }),
          writeChunk: (chunk) =>
            ctx.runMutation(internal.wantlist.applySyncChunk, {
              username: creds.username,
              ...chunk,
            }),
        });

      // Wantlist items that are now in the collection — drives the
      // "Now in your collection" crossover prompt.
      const collectionRids = new Set(albums.map((a) => a.release_id));
      const crossovers = wants.filter((w) => collectionRids.has(w.release_id));

      // Collection value (non-fatal)
      await setStatus("value");
      let collectionValue: {
        minimum: number;
        median: number;
        maximum: number;
        currency: string;
        fetchedAt: number;
      } | null = null;
      try {
        collectionValue = await fetchCollectionValueInternal(creds);
        await ctx.runMutation(api.users.updateCollectionValue, {
          sessionToken: args.sessionToken,
          collection_value: JSON.stringify(collectionValue),
        });
      } catch (e) {
        console.warn("[Discogs] Collection value fetch failed during sync:", e);
      }

      // Persist sync metadata + raw counts for the next boot probe.
      await ctx.runMutation(api.users.updateLastSynced, {
        sessionToken: args.sessionToken,
        collectionCount: profile?.num_collection,
        wantlistCount: profile?.num_wantlist,
        collectionPrivate,
        wantlistPrivate,
      });

      return {
        profile: profile
          ? {
              username: profile.username,
              avatar: profile.avatar,
              profile: profile.profile,
              location: profile.location,
              registered: profile.registered,
              buyerRating: profile.buyerRating,
              buyerRatingStars: profile.buyerRatingStars,
              sellerRating: profile.sellerRating,
              sellerRatingStars: profile.sellerRatingStars,
              releasesContributed: profile.releasesContributed,
              releasesRated: profile.releasesRated,
              numLists: profile.numLists,
              rank: profile.rank,
            }
          : null,
        folders,
        // Copies with every copy on (collection counts count copies, as
        // Discogs does — DW-04 Q6); distinct releases while it's off.
        albumCount: everyCopyOn ? albums.length : countReleases(albums),
        wantCount: wants.length,
        collDiff,
        wantDiff,
        crossovers,
        collectionValue,
        // True when Discogs privacy ("Allow others to browse my …") blocks the
        // read — the client can surface a "this is private on Discogs" note.
        collectionPrivate,
        wantlistPrivate,
        needsReconnect: false,
      };
    } catch (e) {
      if (args.errorsAsValues && isDiscogsUnauthorized(e)) {
        console.warn(`[Discogs] Sync for @${creds.username} got a 401; asking the client to reconnect`);
        return {
          profile: null,
          folders: [],
          albumCount: 0,
          wantCount: 0,
          collDiff: { added: 0, removed: 0, updated: 0 },
          wantDiff: { added: 0, removed: 0, updated: 0 },
          crossovers: [],
          collectionValue: null,
          collectionPrivate: false,
          wantlistPrivate: false,
          needsReconnect: true,
        };
      }
      throw e;
    } finally {
      await setStatus("idle");
    }
  },
});

// 6b. Server-side followed-user sync — fetches a followed user's full
// collection + wantlist and persists slim rows to the followed_items cache.
// Profiles render instantly from the cache; this runs in the background when
// a profile is opened stale (24h TTL, checked client-side) or right after a
// new follow. Replaces the old client hydration loop that re-downloaded every
// followed collection each session and held it in memory only.
export const syncFollowedUser = action({
  args: { sessionToken: v.string(), username: v.string() },
  handler: async (
    ctx,
    args
  ): Promise<{ albums: number; wants: number; isPrivate: boolean }> => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );

    let albums: ProxyAlbum[] = [];
    let isPrivate = false;
    try {
      const result = await fetchCollectionInternal(creds, args.username, true);
      // All formats — the vinyl-only filter was removed with the all-formats
      // change; scope is applied display-only at the viewer's client derive.
      // One row per release: followed_items is per release (DW-04 Q2).
      albums = onePerRelease(result.albums);
    } catch (e: any) {
      if (hasStatus(e, 403)) {
        isPrivate = true;
      } else {
        throw e;
      }
    }

    let wants: ProxyWant[] = [];
    // False when the wantlist fetch failed for any reason other than privacy.
    // The cached wantlist is then left alone: replacing it with the empty
    // list a failed fetch leaves behind wiped the followed user's wantlist on
    // any Discogs hiccup, and collection_synced_at below meant nothing
    // retried it for 24h.
    let wantsFetched = true;
    if (!isPrivate) {
      try {
        wants = await fetchWantlistInternal(creds, args.username);
      } catch (e: any) {
        // A 403 is a private wantlist: empty is the truth, so it still
        // replaces the cache. Anything else keeps what we already have.
        if (!hasStatus(e, 403)) {
          wantsFetched = false;
          console.warn(
            `[Discogs] Wantlist fetch failed for followed @${args.username}; keeping cached wantlist:`,
            e
          );
        }
      }
    }

    // Refresh the stored avatar while we're here (previously a side effect
    // of the old client hydration loop)
    let avatarUrl: string | undefined;
    try {
      const profile = await fetchProfileInternal(creds, args.username);
      avatarUrl = profile.avatar || undefined;
    } catch {
      // Non-critical
    }

    const slim = (x: {
      release_id: number;
      master_id?: number;
      title: string;
      artist: string;
      year: number;
      thumb: string;
      cover: string;
      label: string;
      format?: string;
    } & { dateAdded?: string }) => ({
      release_id: x.release_id,
      master_id: x.master_id || undefined,
      title: x.title,
      artist: x.artist,
      year: x.year,
      thumb: x.thumb || undefined,
      cover: x.cover,
      label: x.label,
      format: x.format || undefined,
      dateAdded: x.dateAdded ?? "",
    });

    // Chunked replace keeps each mutation comfortably under Convex's
    // per-transaction write limits for large collections.
    const CHUNK = 400;
    await ctx.runMutation(internal.followed_items.clearForUser, {
      follower_username: creds.username,
      followed_username: args.username,
      kind: "collection",
    });
    for (let i = 0; i < albums.length; i += CHUNK) {
      await ctx.runMutation(internal.followed_items.appendItems, {
        follower_username: creds.username,
        followed_username: args.username,
        kind: "collection",
        items: albums.slice(i, i + CHUNK).map(slim),
      });
    }
    if (wantsFetched) {
      await ctx.runMutation(internal.followed_items.clearForUser, {
        follower_username: creds.username,
        followed_username: args.username,
        kind: "want",
      });
      for (let i = 0; i < wants.length; i += CHUNK) {
        await ctx.runMutation(internal.followed_items.appendItems, {
          follower_username: creds.username,
          followed_username: args.username,
          kind: "want",
          items: wants.slice(i, i + CHUNK).map(slim),
        });
      }
    }

    await ctx.runMutation(internal.following.updateSyncMeta, {
      follower_username: creds.username,
      following_username: args.username,
      collection_synced_at: Date.now(),
      is_private: isPrivate,
      avatar_url: avatarUrl,
    });

    return { albums: albums.length, wants: wants.length, isPrivate };
  },
});

// 7. Update collection instance (custom fields)
export const proxyUpdateCollectionInstance = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    folderId: v.number(),
    releaseId: v.number(),
    instanceId: v.number(),
    fields: v.object({
      mediaCondition: v.optional(v.string()),
      sleeveCondition: v.optional(v.string()),
      notes: v.optional(v.string()),
      /** 1–5 stars, or 0 to clear the rating. Unlike the other three this is
       *  NOT a custom field — see the instance POST at the end of the handler. */
      rating: v.optional(v.number()),
    }),
    customFields: v.optional(v.array(v.object({
      fieldId: v.number(),
      value: v.string(),
    }))),
    /** Opt-in for `{ skippedFields }`. Clients that don't send it get `null`, as
     *  before WO-07: the shipped native builds call this with convex-swift's
     *  no-result `action`, which throws on any answer but null, so returning the
     *  object unconditionally made every edit look failed (2026-11-12 hotfix). */
    errorsAsValues: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ skippedFields: string[] } | null> => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const fieldDefs = await fetchCustomFieldsInternal(
      creds.username,
      creds.access_token,
      creds.token_secret
    );
    const fieldMap = buildFieldMap(fieldDefs);

    const updates: { fieldId: number; value: string }[] = [];
    // Named fields whose Discogs custom field doesn't exist for this user
    // (renamed or deleted on Discogs). They used to be dropped silently and the
    // call still reported success, so the client wrote its cache and the next
    // sync reverted the edit. The names go back to the caller (WO-07, A-22).
    const skippedFields: string[] = [];
    const named: [string, string | undefined, number | null | undefined][] = [
      ["mediaCondition", args.fields.mediaCondition, fieldMap.mediaConditionId],
      ["sleeveCondition", args.fields.sleeveCondition, fieldMap.sleeveConditionId],
      ["notes", args.fields.notes, fieldMap.notesId],
    ];
    for (const [name, value, fieldId] of named) {
      if (value === undefined) continue;
      if (fieldId != null) updates.push({ fieldId, value });
      else skippedFields.push(name);
    }

    if (args.customFields) {
      for (const cf of args.customFields) {
        updates.push({ fieldId: cf.fieldId, value: cf.value });
      }
    }

    for (const update of updates) {
      const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders/${args.folderId}/releases/${args.releaseId}/instances/${args.instanceId}/fields/${update.fieldId}`;
      const res = await discogsFetch(
        "POST",
        url,
        creds.access_token,
        creds.token_secret,
        JSON.stringify({ value: update.value })
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(
          `Failed to update field ${update.fieldId} for instance ${args.instanceId} (${res.status})${body ? ": " + body : ""}`
        );
      }
    }

    // Rating is not a custom field: Discogs' "Change Rating Of Release" posts
    // to the INSTANCE url (no /fields/{id} segment) — the same endpoint and
    // call shape proxyMoveToFolder uses to move a record between folders. So
    // it rides along here as one more write in the same "edit this copy"
    // action rather than needing an action of its own.
    if (args.fields.rating !== undefined) {
      const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders/${args.folderId}/releases/${args.releaseId}/instances/${args.instanceId}`;
      const res = await discogsFetch(
        "POST",
        url,
        creds.access_token,
        creds.token_secret,
        // 0 is Discogs' own "clear the rating" value on the write side, even
        // though it must never be stored as a rating on the read side.
        JSON.stringify({ rating: args.fields.rating })
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(
          `Failed to rate release ${args.releaseId} (${res.status})${body ? ": " + body : ""}`
        );
      }
    }

    return args.errorsAsValues ? { skippedFields } : null;
  },
});

// 8. Move to folder — single in-place POST preserves instance_id and date_added
export const proxyMoveToFolder = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    oldFolderId: v.number(),
    newFolderId: v.number(),
    releaseId: v.number(),
    instanceId: v.number(),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );

    // Single call: POST to the existing instance URL with new folder_id in body
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders/${args.oldFolderId}/releases/${args.releaseId}/instances/${args.instanceId}`;
    const res = await discogsFetch(
      "POST",
      url,
      creds.access_token,
      creds.token_secret,
      JSON.stringify({ folder_id: args.newFolderId })
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to move release ${args.releaseId} to folder ${args.newFolderId} (${res.status})${body ? ": " + body : ""}`
      );
    }

    return { success: true };
  },
});

// 9. Remove from collection
export const proxyRemoveFromCollection = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    folderId: v.number(),
    releaseId: v.number(),
    instanceId: v.number(),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const user = encodeURIComponent(creds.username);
    const instanceUrl = (folderId: number) =>
      `${BASE}/users/${user}/collection/folders/${folderId}/releases/${args.releaseId}/instances/${args.instanceId}`;
    let res = await discogsFetch(
      "DELETE",
      instanceUrl(args.folderId),
      creds.access_token,
      creds.token_secret
    );
    if (res.status === 404) {
      // A 404 means either "already gone" or "not in that folder" — the
      // client's folder_id can be stale (moved on another device or on
      // discogs.com). Treating every 404 as removed dropped a release from
      // the app that was still in the collection. Look up where this copy
      // actually lives: gone → done; moved → delete it from its real folder.
      const lookup = await discogsFetch(
        "GET",
        `${BASE}/users/${user}/collection/releases/${args.releaseId}`,
        creds.access_token,
        creds.token_secret
      );
      if (lookup.status === 404) return;
      if (!lookup.ok) {
        throw new Error(`Failed to verify removal of release ${args.releaseId} (${lookup.status})`);
      }
      const data = await lookup.json();
      const copy = (data?.releases ?? []).find(
        (r: { instance_id?: number }) => r.instance_id === args.instanceId
      ) as { folder_id?: number } | undefined;
      if (!copy) return;
      if (typeof copy.folder_id !== "number" || copy.folder_id === args.folderId) {
        throw new Error(`Failed to remove release ${args.releaseId} from collection (404)`);
      }
      res = await discogsFetch(
        "DELETE",
        instanceUrl(copy.folder_id),
        creds.access_token,
        creds.token_secret
      );
      if (res.status === 404) return;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to remove release ${args.releaseId} from collection (${res.status})${body ? ": " + body : ""}`
      );
    }
  },
});

// 10. Add to wantlist
export const proxyAddToWantlist = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    releaseId: v.number(),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/wants/${args.releaseId}`;
    const res = await discogsFetch(
      "PUT",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to add release ${args.releaseId} to wantlist (${res.status})${body ? ": " + body : ""}`
      );
    }
    const data = await res.json();
    const bi = data.basic_information;
    const artist = (bi?.artists || [])
      .map((a: { name: string; anv: string }) =>
        formatArtistName(a.anv || a.name)
      )
      .join(", ");
    return {
      id: `w-${bi?.id ?? args.releaseId}`,
      release_id: bi?.id ?? args.releaseId,
      master_id: bi?.master_id || undefined,
      title: bi?.title ?? "",
      artist,
      year: bi?.year ?? 0,
      thumb: bi?.thumb || "",
      cover: bi?.cover_image || bi?.thumb || "",
      label: bi?.labels?.[0]?.name || "Unknown",
      format: flattenFormats(bi?.formats) || undefined,
      genres: tagListOf(bi?.genres),
      styles: tagListOf(bi?.styles),
      discCount: discCountOf(bi?.formats),
      artistIds: artistIdsOf(bi?.artists),
      // The PUT response carries `date_added`; fall back to today so a fresh
      // add counts toward the recent-adds delta before the next sync.
      dateAdded: (data?.date_added || new Date().toISOString()).split("T")[0],
      priority: false,
    };
  },
});

// 10b. Edit a want's private note (DW-08).
//
// POST /users/{username}/wants/{release_id} with a JSON body, the same call
// shape proxyMoveToFolder and the instance rating use (so there are no query
// parameters to put in the OAuth signature; the JSON body is not part of the
// signature base string). "" clears the note, which Discogs only does for an
// invisible character (see wantNote.ts). Returns null on purpose:
// convex-swift's no-result calls throw on any other answer. The caller writes
// the cache afterwards (wantlist.updateNotes), the PWA's write rule.
export const proxyEditWantNotes = action({
  args: {
    sessionToken: v.string(),
    /** Accepted for symmetry with the neighbours, ignored: the URL always
     *  uses the token's own username. */
    username: v.string(),
    releaseId: v.number(),
    notes: v.string(),
  },
  handler: async (ctx, args): Promise<null> => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/wants/${args.releaseId}`;
    const res = await discogsFetch(
      "POST",
      url,
      creds.access_token,
      creds.token_secret,
      JSON.stringify({ notes: noteForDiscogs(args.notes) })
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to save note on release ${args.releaseId} (${res.status})${body ? ": " + body : ""}`
      );
    }
    // Discogs answers 200 even when it ignores a clear, and replies with the
    // note it kept. Don't tell the person it's gone when it isn't.
    if (isBlankNote(args.notes)) {
      const kept = await res.json().then((d) => noteFromDiscogs(d?.notes), () => "");
      if (kept) throw new Error(`Discogs kept the note on release ${args.releaseId}`);
    }
    return null;
  },
});

// 11. Remove from wantlist
export const proxyRemoveFromWantlist = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    releaseId: v.number(),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/wants/${args.releaseId}`;
    const res = await discogsFetch(
      "DELETE",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (res.status === 404) return;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to remove release ${args.releaseId} from wantlist (${res.status})${body ? ": " + body : ""}`
      );
    }
  },
});

// 12. Fetch release detail (enriched metadata: tracklist, credits, notes, community)
export const proxyFetchRelease = action({
  args: { sessionToken: v.string(), releaseId: v.number() },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/releases/${args.releaseId}`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      throw new Error(
        `Failed to fetch release ${args.releaseId} (${res.status})`
      );
    }
    const data = await res.json();

    // Tracklist
    const tracklist: { position: string; title: string; duration: string }[] = [];
    for (const t of data.tracklist || []) {
      if (t.type_ === "track") {
        tracklist.push({
          position: t.position || "",
          title: t.title || "",
          duration: t.duration || "",
        });
      }
    }

    // Credits (extraartists) — group by role
    const credits: { role: string; name: string }[] = [];
    for (const ea of data.extraartists || []) {
      const name = formatArtistName(ea.anv || ea.name || "");
      // Roles can be comma-separated (e.g. "Producer, Written-By")
      for (const role of (ea.role || "").split(/,\s*/)) {
        if (role && name) {
          credits.push({ role: role.trim(), name });
        }
      }
    }

    // Community
    const community = data.community
      ? {
          rating: data.community.rating?.average ?? null,
          ratingCount: data.community.rating?.count ?? 0,
          have: data.community.have ?? 0,
          want: data.community.want ?? 0,
        }
      : null;

    // Identifiers (barcode, matrix, etc.)
    const identifiers: { type: string; value: string }[] = [];
    for (const id of data.identifiers || []) {
      if (id.type && id.value) {
        identifiers.push({ type: id.type, value: id.value });
      }
    }

    // Images
    const images = (data.images || []).map((img: any) => ({
      uri: (img.uri as string) || "",
      uri150: (img.uri150 as string) || "",
      type: img.type === "primary" ? "primary" as const : "secondary" as const,
      width: (img.width as number) || 0,
      height: (img.height as number) || 0,
    }));

    // Unofficial releases (bootlegs) can't be sold on Discogs, so market
    // data for them is noise — price suggestions come back algorithmic with
    // no sales history behind them. Callers use this to hide the Value section.
    const isUnofficial = (data.formats || []).some(
      (f: { descriptions?: string[] }) =>
        (f.descriptions || []).some(
          (d: string) => d.toLowerCase() === "unofficial release"
        )
    );

    return {
      country: (data.country as string) || "",
      notes: (data.notes as string) || "",
      tracklist,
      credits,
      community,
      identifiers,
      genres: (data.genres as string[]) || [],
      styles: (data.styles as string[]) || [],
      images,
      // Market signal (Tier 1) — asking prices, available to all users
      lowestPrice: typeof data.lowest_price === "number" ? data.lowest_price : null,
      numForSale: typeof data.num_for_sale === "number" ? data.num_for_sale : 0,
      isUnofficial,
    };
  },
});

// 13. Fetch single collection page (for following feed)
export const proxyFetchUserCollectionPage = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    page: v.optional(v.number()),
    perPage: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const pg = args.page ?? 1;
    const pp = args.perPage ?? 50;
    const url = `${BASE}/users/${encodeURIComponent(args.username)}/collection/folders/0/releases?page=${pg}&per_page=${pp}&sort=added&sort_order=desc`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      throw new DiscogsHttpError(
        `Failed to fetch collection page for @${args.username} (${res.status})`,
        res.status
      );
    }
    const data: CollectionPage = await res.json();
    return data.releases.map((r) => {
      const bi = r.basic_information;
      return {
        release_id: bi.id,
        master_id: bi.master_id || undefined,
        title: bi.title,
        artist: bi.artists
          .map((a) => formatArtistName(a.anv || a.name))
          .join(", "),
        year: bi.year || 0,
        thumb: bi.thumb || "",
        cover: bi.cover_image || bi.thumb || "",
        label: bi.labels?.[0]?.name || "Unknown",
        format: flattenFormats(bi.formats) || undefined,
        dateAdded: r.date_added || "",
      };
    });
  },
});

// 13b. Fetch a single page of a user's wantlist (for following feed cache)
export const proxyFetchUserWantlistPage = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    page: v.optional(v.number()),
    perPage: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const pg = args.page ?? 1;
    const pp = args.perPage ?? 50;
    const url = `${BASE}/users/${encodeURIComponent(args.username)}/wants?page=${pg}&per_page=${pp}&sort=added&sort_order=desc`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    // 403 is a private wantlist: empty is the truth. Anything else (429,
    // 5xx, a network error) throws, so the caller doesn't write an empty
    // list over the followed user's cached Feed wants (audit I-03).
    if (res.status === 403) return [];
    if (!res.ok) {
      throw new DiscogsHttpError(
        `Failed to fetch wantlist page for @${args.username} (${res.status})`,
        res.status
      );
    }
    const data: WantPage = await res.json();
    return data.wants.map((w) => {
      const bi = w.basic_information;
      return {
        release_id: bi.id,
        master_id: bi.master_id || undefined,
        title: bi.title,
        artist: bi.artists
          .map((a) => formatArtistName(a.anv || a.name))
          .join(", "),
        year: bi.year || 0,
        thumb: bi.thumb || "",
        cover: bi.cover_image || bi.thumb || "",
        label: bi.labels?.[0]?.name || "Unknown",
        format: flattenFormats(bi.formats) || undefined,
        dateAdded: w.date_added || "",
      };
    });
  },
});

// 14. Fetch folders (with id, name, count)
export const proxyFetchFolders = action({
  args: { sessionToken: v.string(), username: v.string() },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok)
      throw new Error(`Failed to fetch folders (${res.status})`);
    const data = await res.json();
    return (data.folders || []).map(
      (f: { id: number; name: string; count: number }) => ({
        id: f.id as number,
        name: f.name as string,
        count: (f.count as number) || 0,
      })
    );
  },
});

// 15. Create folder
export const proxyCreateFolder = action({
  args: { sessionToken: v.string(), username: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders`;
    const res = await discogsFetch(
      "POST",
      url,
      creds.access_token,
      creds.token_secret,
      JSON.stringify({ name: args.name })
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to create folder (${res.status})${body ? ": " + body : ""}`
      );
    }
    const data = await res.json();
    return {
      id: data.id as number,
      name: data.name as string,
      count: (data.count as number) || 0,
    };
  },
});

// 16. Rename folder
export const proxyRenameFolder = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    folderId: v.number(),
    name: v.string(),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders/${args.folderId}`;
    const res = await discogsFetch(
      "POST",
      url,
      creds.access_token,
      creds.token_secret,
      JSON.stringify({ name: args.name })
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to rename folder (${res.status})${body ? ": " + body : ""}`
      );
    }
    const data = await res.json();
    return {
      id: data.id as number,
      name: data.name as string,
      count: (data.count as number) || 0,
    };
  },
});

// 17. Delete folder
export const proxyDeleteFolder = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    folderId: v.number(),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders/${args.folderId}`;
    const res = await discogsFetch(
      "DELETE",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to delete folder (${res.status})${body ? ": " + body : ""}`
      );
    }
    return { deleted: true as const, folder_id: args.folderId };
  },
});

// 18. Update user profile (profile text, location)
export const proxyUpdateProfile = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    profile: v.optional(v.string()),
    location: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}`;
    const payload: Record<string, string> = {};
    if (args.profile !== undefined) payload.profile = args.profile;
    if (args.location !== undefined) payload.location = args.location;
    const res = await discogsFetch(
      "POST",
      url,
      creds.access_token,
      creds.token_secret,
      JSON.stringify(payload)
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `Failed to update profile (${res.status})${text ? ": " + text : ""}`
      );
    }
    const data = await res.json();
    return {
      profile: (data.profile as string) || "",
      location: (data.location as string) || "",
    };
  },
});

// 19. Add release to collection
export const proxyAddToCollection = action({
  args: {
    sessionToken: v.string(),
    username: v.string(),
    releaseId: v.number(),
    folderId: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const folderId = args.folderId ?? 1; // default to Uncategorized
    const url = `${BASE}/users/${encodeURIComponent(creds.username)}/collection/folders/${folderId}/releases/${args.releaseId}`;
    const res = await discogsFetch(
      "POST",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to add release ${args.releaseId} to collection (${res.status})${body ? ": " + body : ""}`
      );
    }
    const data = await res.json();
    const instanceId: number = data.instance_id;

    // Fetch release info to build a full Album-like object
    const releaseUrl = `${BASE}/releases/${args.releaseId}`;
    const releaseRes = await discogsFetch(
      "GET",
      releaseUrl,
      creds.access_token,
      creds.token_secret
    );
    if (!releaseRes.ok) {
      // Return minimal data even if release fetch fails
      return {
        instance_id: instanceId,
        release_id: args.releaseId,
        folder_id: folderId,
      };
    }
    const rd = await releaseRes.json();
    const artist = (rd.artists || [])
      .map((a: { name: string; anv: string }) =>
        formatArtistName(a.anv || a.name)
      )
      .join(", ");
    const label = rd.labels?.[0]?.name || "Unknown";
    const catno = rd.labels?.[0]?.catno || "";
    const formatParts: string[] = [];
    for (const fmt of rd.formats || []) {
      if (fmt.name) formatParts.push(fmt.name);
      for (const desc of fmt.descriptions || []) formatParts.push(desc);
    }

    // Include the user's custom field definitions (empty values) so the fresh
    // add matches what a full sync produces — without this, custom fields
    // don't appear on the album (or in edit mode) until the next sync.
    const fieldDefs = await fetchCustomFieldsInternal(
      creds.username,
      creds.access_token,
      creds.token_secret
    );
    const fieldMap = buildFieldMap(fieldDefs);
    const customFields: { name: string; value: string; fieldId: number; type: string; options?: string[] }[] = [];
    for (const [fieldId, fieldInfo] of fieldMap.otherFields) {
      customFields.push({
        name: fieldInfo.name,
        value: "",
        fieldId,
        type: fieldInfo.type,
        ...(fieldInfo.options && { options: fieldInfo.options }),
      });
    }

    return {
      customFields: customFields.length > 0 ? customFields : undefined,
      instance_id: instanceId,
      release_id: args.releaseId,
      master_id: rd.master_id || undefined,
      folder_id: folderId,
      title: rd.title ?? "",
      artist,
      year: rd.year ?? 0,
      thumb: rd.thumb || "",
      cover: primaryImageUrl(rd.images) || rd.thumb || "",
      label,
      catalogNumber: catno,
      format: formatParts.join(", "),
      // Same free-data fields the sync mapper writes, so a fresh add is
      // immediately matchable by session rules instead of waiting a sync.
      // No rating — a record you just added has never been rated.
      genres: tagListOf(rd.genres),
      styles: tagListOf(rd.styles),
      discCount: discCountOf(rd.formats),
      artistIds: artistIdsOf(rd.artists),
      dateAdded: new Date().toISOString(),
      discogsUrl: rd.uri ? `https://www.discogs.com${rd.uri.replace("https://api.discogs.com", "")}` : `https://www.discogs.com/release/${args.releaseId}`,
    };
  },
});

// ─── Standalone database search & market lookup ───

// 23. No-op that warms the "use node" runtime when the Look It Up panel
// opens, so the first search doesn't also pay the container cold start.
export const warm = action({
  args: {},
  handler: async () => true,
});

// 20. Search the Discogs database (all formats — the all-formats change
// removed the vinyl-only release filter; scope is a display concern applied
// at the client derive, and the pressing picker exposes a Format facet chip).
export const proxySearchDatabase = action({
  args: {
    sessionToken: v.string(),
    query: v.string(),
    searchType: v.optional(v.union(v.literal("master"), v.literal("release"))),
    page: v.optional(v.number()),
    /* Native /database/search filter params, applied server-side so they narrow
       the whole result set rather than the page the client happens to hold.
       Note the endpoint takes filters but exposes no `sort` — unlike
       /masters/{id}/versions, which is why the pressing picker can sort by
       year and this cannot. */
    format: v.optional(v.string()),
    genre: v.optional(v.string()),
    /* A scanned or typed barcode, sent as Discogs' own `barcode=` filter in
       place of `q`. As free text a code matches any field — a grocery EAN-8
       ("00569408") found a release by its catalog number — whereas `barcode`
       only matches the Barcode identifier, so a code no release carries
       comes back empty. When set, `query` is ignored (still required, so the
       installed native build's calls validate unchanged). */
    barcode: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const type = args.searchType ?? "master";
    const page = args.page ?? 1;
    const term = args.barcode
      ? `barcode=${encodeURIComponent(args.barcode)}`
      : `q=${encodeURIComponent(args.query)}`;
    let url = `${BASE}/database/search?${term}&type=${type}&per_page=25&page=${page}`;
    if (args.format) url += `&format=${encodeURIComponent(args.format)}`;
    if (args.genre) url += `&genre=${encodeURIComponent(args.genre)}`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      throw new Error(`Search failed (${res.status})`);
    }
    const data = await res.json();
    const results = (data.results || []).map((r: any) => {
      // Search returns a combined "Artist - Title" string
      const combined: string = r.title || "";
      const sep = combined.indexOf(" - ");
      const artist = sep > 0 ? formatArtistName(combined.slice(0, sep)) : "";
      const title = sep > 0 ? combined.slice(sep + 3) : combined;
      const isMaster = r.type === "master";
      return {
        id: (r.id as number) || 0,
        type: isMaster ? ("master" as const) : ("release" as const),
        masterId: (r.master_id as number) || (isMaster ? (r.id as number) : 0),
        title,
        artist,
        year: Number(r.year) || 0,
        thumb: (r.thumb as string) || "",
        cover: (r.cover_image as string) || (r.thumb as string) || "",
        label: Array.isArray(r.label) ? (r.label[0] as string) || "" : "",
        catno: (r.catno as string) || "",
        country: (r.country as string) || "",
        format: Array.isArray(r.format) ? r.format.join(", ") : "",
        have: (r.community?.have as number) ?? 0,
        want: (r.community?.want as number) ?? 0,
      };
    });
    return {
      results,
      page: (data.pagination?.page as number) ?? page,
      totalPages: (data.pagination?.pages as number) ?? 1,
      totalItems: (data.pagination?.items as number) ?? results.length,
    };
  },
});

// 21. Fetch pressings of a master (server-side filtered/paginated). All
// formats by default; the optional `format` arg (native versions param, like
// country/year/label) narrows to one media type when the picker's Format
// facet chip is set. The mainRelease probe below is also format-independent.
export const proxyFetchMasterVersions = action({
  args: {
    sessionToken: v.string(),
    masterId: v.number(),
    page: v.optional(v.number()),
    country: v.optional(v.string()),
    year: v.optional(v.string()),
    label: v.optional(v.string()),
    format: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const page = args.page ?? 1;
    let url = `${BASE}/masters/${args.masterId}/versions?per_page=25&page=${page}&sort=released&sort_order=asc`;
    if (args.country) url += `&country=${encodeURIComponent(args.country)}`;
    if (args.year) url += `&released=${encodeURIComponent(args.year)}`;
    if (args.label) url += `&label=${encodeURIComponent(args.label)}`;
    if (args.format) url += `&format=${encodeURIComponent(args.format)}`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch pressings (${res.status})`);
    }
    const data = await res.json();
    const versions = (data.versions || []).map((ver: any) => ({
      releaseId: (ver.id as number) || 0,
      title: (ver.title as string) || "",
      format: (ver.format as string) || "",
      // The MEDIUM, which `format` does not carry: the versions endpoint
      // returns `format` as the release's `descriptions` joined ("LP, Album"),
      // leaving the medium in its own array. Dropping it is why the picker's
      // media badge classified every row as "Other" and never rendered.
      majorFormats: Array.isArray(ver.major_formats)
        ? (ver.major_formats as unknown[]).map(String).filter(Boolean)
        : [],
      label: (ver.label as string) || "",
      catno: (ver.catno as string) || "",
      country: (ver.country as string) || "",
      year: Number(ver.released) || 0,
      thumb: (ver.thumb as string) || "",
      inCollection: ((ver.stats?.user?.in_collection as number) ?? 0) > 0,
      inWantlist: ((ver.stats?.user?.in_wantlist as number) ?? 0) > 0,
      haveCount: (ver.stats?.community?.in_collection as number) ?? 0,
    }));

    // Filter facets (modern API; may be absent) — used for filter chips
    const facets = Array.isArray(data.filter_facets)
      ? data.filter_facets.map((f: any) => ({
          id: String(f.id ?? ""),
          title: String(f.title ?? ""),
          values: Array.isArray(f.values)
            ? f.values.map((x: any) => ({
                value: String(x.value ?? ""),
                title: String(x.title ?? x.value ?? ""),
                count: Number(x.count) || 0,
              }))
            : [],
        }))
      : [];

    // Main release — fallback for the pinned "most collected" row.
    // Only worth one extra request on an unfiltered first page.
    let mainReleaseId = 0;
    if (page === 1 && !args.country && !args.year && !args.label && !args.format) {
      const mRes = await discogsFetch(
        "GET",
        `${BASE}/masters/${args.masterId}`,
        creds.access_token,
        creds.token_secret
      );
      if (mRes.ok) {
        const m = await mRes.json();
        mainReleaseId = (m.main_release as number) || 0;
      }
    }

    return {
      versions,
      facets,
      mainReleaseId,
      page: (data.pagination?.page as number) ?? page,
      totalPages: (data.pagination?.pages as number) ?? 1,
      totalItems: (data.pagination?.items as number) ?? versions.length,
    };
  },
});

// 22. Condition-tiered price suggestions (Tier 2 market data).
// Discogs only serves this to users with seller settings filled out —
// callers must treat null as "no data" and degrade silently.
export const proxyFetchMarketData = action({
  args: { sessionToken: v.string(), releaseId: v.number() },
  handler: async (ctx, args) => {
    const creds = await ctx.runQuery(
      internal.discogsHelpers.getUserCredentials,
      { sessionToken: args.sessionToken }
    );
    const url = `${BASE}/marketplace/price_suggestions/${args.releaseId}`;
    const res = await discogsFetch(
      "GET",
      url,
      creds.access_token,
      creds.token_secret
    );
    if (!res.ok) return null;
    const data = await res.json();
    const suggestions: { condition: string; value: number; currency: string }[] = [];
    for (const [condition, priceRaw] of Object.entries(data || {})) {
      const price = priceRaw as { currency?: string; value?: number };
      if (typeof price?.value === "number" && price.value > 0) {
        suggestions.push({
          condition,
          value: price.value,
          currency: price.currency || "USD",
        });
      }
    }
    return suggestions.length ? suggestions : null;
  },
});

// ── Per-album market value drip (Spec 6A.1) ──
// Daily cron (see convex/crons.ts). Prices are stored once per RELEASE in the
// shared `market_values` table, not per user — a release's lowest ask is the
// same for everyone who owns it, so one fetch serves all owners. Each run:
//   1. seed the shared set from all collections (picks up new releases, and
//      migrates any values from the legacy per-user collection fields),
//   2. fetch a batch of the stalest releases with ONE designated account's
//      token (the Discogs username in the HG_DRIP_USERNAME Convex env var).
//      It is 40 calls a day, so one token is plenty, and it keeps us from
//      borrowing other people's credentials (audit D-04). If the var is
//      unset, the user is missing, or Discogs rejects the token (401/403), the
//      run logs once and ends without touching any row's fetchedAt.
// See docs/market-value-drip.md for the full write-up + scaling analysis.
export const marketValueDrip = internalAction({
  args: {},
  handler: async (ctx) => {
    // The designated account. Nothing runs without it: no seed, no fetch.
    const username = process.env.HG_DRIP_USERNAME?.trim();
    if (!username) {
      console.warn("[marketDrip] HG_DRIP_USERNAME is not set; skipping the run");
      return;
    }
    const creds = await ctx.runQuery(internal.discogsHelpers.getDripCredentials, { username });
    if (!creds) {
      console.warn("[marketDrip] HG_DRIP_USERNAME names no user with a stored token; skipping the run");
      return;
    }

    // 1. Keep the shared set current (also migrates legacy per-user values).
    try {
      await ctx.runMutation(internal.market_values.seedFromCollection, {});
    } catch (e) {
      console.warn("[marketDrip] seed failed:", e);
    }

    // 2. Price the stalest batch, one Discogs request per unique release.
    const staleBefore = Date.now() - MARKET_STALE_MS;
    const batch = await ctx.runQuery(internal.market_values.getDripBatch, {
      staleBefore,
      wantedStaleBefore: Date.now() - MARKET_WANTED_STALE_MS,
      limit: MARKET_BATCH_SIZE,
    });

    for (const { releaseId } of batch) {
      try {
        const res = await discogsFetch(
          "GET",
          `${BASE}/marketplace/stats/${releaseId}?curr_abbr=${MARKET_CURRENCY}`,
          creds.accessToken,
          creds.tokenSecret
        );
        if (res.status === 401 || res.status === 403) {
          // The token itself is the problem, not the release. Stop here and
          // leave the rest of the batch (and this release) untouched, so
          // nothing is marked "checked" without being priced.
          console.warn(`[marketDrip] token for the designated account was rejected (${res.status}); ending the run`);
          return;
        }
        if (!res.ok) {
          // Release-level/transient non-200 — advance fetchedAt only (value
          // preserved) so a failing release moves to the back of the queue
          // instead of clogging.
          await ctx.runMutation(internal.market_values.setValue, {
            releaseId,
            fetchedAt: Date.now(),
          });
          continue;
        }
        const data = await res.json();
        // Stats returns lowest_price as { value, currency } | null. null (or a
        // missing value) means no active listings.
        const lp = data?.lowest_price;
        const value = lp && typeof lp.value === "number" ? lp.value : null;
        // num_for_sale backs the Wantlist's "6 for sale". Missing with no
        // ask means none listed; missing beside an ask stays unknown.
        const numForSale =
          typeof data?.num_for_sale === "number" ? data.num_for_sale : value === null ? 0 : undefined;
        await ctx.runMutation(internal.market_values.setValue, {
          releaseId,
          fetchedAt: Date.now(),
          value,
          ...(numForSale !== undefined ? { numForSale } : {}),
        });
      } catch (e) {
        console.warn(`[marketDrip] stats fetch failed for ${releaseId}:`, e);
        // Advance fetchedAt so we don't re-hit it every run (retries in 30d).
        try {
          await ctx.runMutation(internal.market_values.setValue, {
            releaseId,
            fetchedAt: Date.now(),
          });
        } catch { /* ignore */ }
      }
    }
  },
});
