// The cache-hints route: which of the torrents Ether lists DMM's users hold on
// Real-Debrid or AllDebrid. 1.1.0 is asked on a viewer's Play, 1.2.0 once per
// completed title search (debrid_cache_hints_search).

import type { DebridCacheHintCandidate } from "./sdk/types.ts";
import { normalizeHash } from "./torznab.ts";

/** Ether kind → DMM availability service. Other kinds are not asked. */
export const KIND_TO_SERVICE: Record<string, "rd" | "ad"> = { realdebrid: "rd", alldebrid: "ad" };
export const SERVICE_TO_KIND: Record<"rd" | "ad", string> = { rd: "realdebrid", ad: "alldebrid" };
/**
 * DMM's limit per availability call (its sponsor API documentation). Ether's
 * search-time ask names at most 100 torrents, so one call per service covers
 * it: at most two calls and 200 hashes of the minute's 25 and 2,500.
 */
export const MAX_HASHES_PER_CALL = 100;
/** The route has 500 ms for every hint plugin together; each availability request gets 350 ms. */
export const HINTS_FETCH_TIMEOUT_MS = 350;
/**
 * Everything, from the handler's first statement, stays inside this; with less
 * than a fetch's time left, nothing is sent. (Ether's X-Ether-Deadline header
 * has whole-second precision on a Play ask, too coarse for a 500 ms route, so
 * this route keeps the entry timer.)
 */
export const HINTS_BUDGET_MS = 450;

/** Ether's deadline for a search-time ask (1.2.0): two seconds at most, less when the search has less left. */
export const SEARCH_HINTS_ROUTE_MS = 2000;
/** Time 1.2.0 keeps back from that deadline to return the answer. */
export const SEARCH_HINTS_MARGIN_MS = 200;
/** 1.2.0: with less than this left for an availability request, nothing is sent. */
export const SEARCH_HINTS_MIN_FETCH_MS = 250;

/** How one package version times the cache-hints route, and whether it reads DMM's own rate counters. */
export interface HintsTiming {
  /** Everything stays inside this from the handler's first statement; also the budget when Ether sends no usable deadline. */
  budgetMs: number;
  /** Whether the call's X-Ether-Deadline is followed too (to the millisecond on a search-time ask, never later than the real one), less marginMs. */
  followDeadline: boolean;
  marginMs: number;
  /** Each availability request's timeout; 0: whatever is left of the budget. */
  fetchMs: number;
  /** With less than this left, nothing is sent (or a reservation is given back unsent). */
  minFetchMs: number;
  /** A reservation given back unsent stops counting at once (true), or counts a window like a sent call (false). */
  cancelUnsent: boolean;
  /** DMM's x-ratelimit-* headers on every answer (feed, availability, the settings test) are counted in the limiter (true), or ignored (false). */
  rateHeaders: boolean;
  /** A pause a hints answer asks for (a 429, a refused key) is kept in memory and written by the next reservation (true), or written before answering (false). */
  holdPauses: boolean;
}

/** 1.1.0, asked on Play: 450 ms from entry, 350 ms per request, whatever the header says. */
export const PLAY_HINTS_TIMING: HintsTiming = {
  budgetMs: HINTS_BUDGET_MS,
  followDeadline: false,
  marginMs: 0,
  fetchMs: HINTS_FETCH_TIMEOUT_MS,
  minFetchMs: HINTS_FETCH_TIMEOUT_MS,
  cancelUnsent: false,
  rateHeaders: false,
  holdPauses: false,
};

/**
 * 1.2.0, asked at search time: to Ether's X-Ether-Deadline less 200 ms, and
 * never more than 1.8 s from entry (Ether's 2 s less the margin, also used
 * when the header is missing or unreadable). Each request gets what is left.
 * Its feed and availability answers' rate headers are read (limiter.ts observe),
 * and no KV is touched after its requests return.
 */
export const SEARCH_HINTS_TIMING: HintsTiming = {
  budgetMs: SEARCH_HINTS_ROUTE_MS - SEARCH_HINTS_MARGIN_MS,
  followDeadline: true,
  marginMs: SEARCH_HINTS_MARGIN_MS,
  fetchMs: 0,
  minFetchMs: SEARCH_HINTS_MIN_FETCH_MS,
  cancelUnsent: true,
  rateHeaders: true,
  holdPauses: true,
};

/** When a hints call must be done: budgetMs after entry, and, when followed, no later than Ether's deadline less the margin. */
export function hintsEnd(t: HintsTiming, entry: number, deadlineAt?: number): number {
  let end = entry + t.budgetMs;
  if (t.followDeadline && deadlineAt !== undefined && Number.isFinite(deadlineAt)) end = Math.min(end, deadlineAt - t.marginMs);
  return end;
}

/** An availability request's timeout with `left` ms until the call's end. */
export function hintsFetchMs(t: HintsTiming, left: number): number {
  return t.fetchMs > 0 ? t.fetchMs : left;
}

/** Per DMM service, the hashes to ask about, in the order Ether listed them. */
export function plan(candidates: DebridCacheHintCandidate[], includePrivate: boolean): Map<"rd" | "ad", string[]> {
  const out = new Map<"rd" | "ad", string[]>();
  const list0 = (Array.isArray(candidates) ? candidates : []).filter((c) => c && typeof c === "object");
  // A hash flagged private on any candidate is private everywhere, including an unflagged duplicate.
  const privateHashes = new Set<string>();
  if (!includePrivate) {
    for (const c of list0) {
      const h = normalizeHash(String(c.infoHash ?? ""));
      if (c.private === true && h) privateHashes.add(h);
    }
  }
  for (const c of list0) {
    if (c.private === true && !includePrivate) continue;
    const hash = normalizeHash(String(c.infoHash ?? ""));
    if (!hash || privateHashes.has(hash)) continue;
    for (const kind of Array.isArray(c.providerKinds) ? c.providerKinds : []) {
      const svc = KIND_TO_SERVICE[String(kind)];
      if (!svc) continue;
      const list = out.get(svc) ?? [];
      if (!list.includes(hash) && list.length < MAX_HASHES_PER_CALL) list.push(hash);
      out.set(svc, list);
    }
  }
  return out;
}

// Names Real-Debrid refuses to add or serve (matched on the torrent's root
// names and on the video files it would select). Three are matched in exact
// case only.
const RD_REFUSED_EXACT = ["WEB-DL", "WEB.x264", "WEB.H264"];
const RD_REFUSED_ANY = ["webrip", "bdrip", "hdrip", "dvdrip", "hdtv.x264", "hdtv.xvid", "bluray.x264", "p.bluray.dts"];
const VIDEO_EXT = /\.(avi|flv|m2ts|m4v|mkv|mov|mp4|mpg|mpeg|ts|webm|wmv)$/i;
const SAMPLE = /\b(sample|trailer)\b/i;

export function realDebridRefuses(name: string): boolean {
  if (!name) return false;
  if (RD_REFUSED_EXACT.some((s) => name.includes(s))) return true;
  const lower = name.toLowerCase();
  return RD_REFUSED_ANY.some((s) => lower.includes(s));
}

function selectedVideos(paths: string[]): string[] {
  const videos: string[] = [];
  const samples: string[] = [];
  for (const p of paths) {
    const base = p.replace(/^\/+/, "");
    if (base.toLowerCase().startsWith("rarbg") || !VIDEO_EXT.test(p)) continue;
    (SAMPLE.test(p) ? samples : videos).push(p);
  }
  return videos.length > 0 ? videos : samples;
}

// DMM's docs give the request but not the answer's JSON: only that
// `available` lists the hashes DMM users found cached, "with their files", and
// that a hash missing from it is unknown, not uncached. Both plausible shapes
// are read, for the entries and for each entry's files: an array (of rows with
// a `hash`, or of bare hashes) and a map keyed by hash (or, for files, by file
// id). An entry that is missing, false or null writes nothing.

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** [hash, row] pairs from `available`, whichever shape it has. */
function entries(available: unknown): Array<[string, unknown]> {
  if (Array.isArray(available)) {
    return available.map((r): [string, unknown] => {
      if (typeof r === "string") return [r, null];
      const o = obj(r);
      return [str(o?.hash) || str(o?.infoHash), o];
    });
  }
  const map = obj(available);
  if (!map) return [];
  return Object.entries(map)
    .filter(([, row]) => row !== false && row !== null && row !== undefined && row !== 0)
    .map(([h, row]): [string, unknown] => [str(obj(row)?.hash) || h, row]);
}

/** File names an entry carries, from a files array or map (or the entry itself when it is a files array). */
function filePaths(row: unknown): string[] {
  const o = obj(row);
  const files = Array.isArray(row) ? row : o?.files;
  const one = (f: unknown, k?: string): string => {
    if (typeof f === "string") return f;
    const fo = obj(f);
    const named = str(fo?.path) || str(fo?.filename) || str(fo?.name);
    if (named) return named;
    return k && VIDEO_EXT.test(k) ? k : "";
  };
  if (Array.isArray(files)) return files.map((f) => one(f)).filter(Boolean);
  const fm = obj(files);
  return fm ? Object.entries(fm).map(([k, f]) => one(f, k)).filter(Boolean) : [];
}

/**
 * The asked hashes DMM lists as available. For Real-Debrid, an entry is left
 * out when a name it actually carries (the torrent's, or a video file's) is
 * one Real-Debrid refuses; an entry with no names passes.
 */
export function readAvailability(service: "rd" | "ad", asked: string[], body: string): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const [raw, row] of entries(obj(doc)?.available)) {
    const hash = normalizeHash(raw);
    if (!hash || !asked.includes(hash) || out.includes(hash)) continue;
    if (service === "rd") {
      const o = obj(row);
      const names = [str(o?.filename), str(o?.originalFilename), str(o?.name)].filter(Boolean);
      const fileNames = selectedVideos(filePaths(row)).map((p) => p.slice(p.lastIndexOf("/") + 1));
      if (names.some(realDebridRefuses) || fileNames.some(realDebridRefuses)) continue;
    }
    out.push(hash);
  }
  return out;
}
