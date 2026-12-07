// The feed source: one title's search on DMM's cached Torznab feed.

import type { StreamItem } from "./sdk/types.ts";
import { SERVICES, type DmmSettings, type Service } from "./config.ts";
import { parseTorznab, type FeedItem, type ParsedFeed } from "./torznab.ts";

/** DMM pages at the limit sent, at most 100 (ten when none is sent). */
export const PAGE_SIZE = 100;
/** Ether's deadline for /stream/* calls to a native plugin (1.0.0, 1.1.0). */
export const STREAM_ROUTE_MS = 3000;
/** Time kept back from the call's deadline to return the answer. */
export const RETURN_MARGIN_MS = 300;
/** Everything stays inside this when only the entry timer is known (route deadline less the margin). */
export const STREAM_BUDGET_MS = STREAM_ROUTE_MS - RETURN_MARGIN_MS;
/** No feed fetch, first or second page, waits longer than this. */
export const SINGLE_PAGE_FETCH_MS = 2500;
/** The first of two possible pages gets less, so a second page can still fit. */
export const FIRST_OF_TWO_FETCH_MS = 2000;
/** A second page starts only while at least this much of the budget is left. */
export const SECOND_PAGE_MIN_LEFT_MS = 1500;
/** Less time than this left for a fetch: do not send it. */
export const MIN_FETCH_MS = 250;

/** How one package version times a search and the settings test's fetch. */
export interface Timing {
  /** The /stream/* deadline Ether gives this version; also the fallback when it sends no X-Ether-Deadline. */
  routeMs: number;
  /** Whether a search also works to the call's X-Ether-Deadline (whole seconds, never later than the real one). */
  followDeadline: boolean;
  /** A search never runs longer than this from its entry. */
  searchMaxMs: number;
  /** No feed fetch (any page, the settings test's) waits longer than this. */
  fetchMaxMs: number;
  /** The first of two possible pages waits at most this. */
  firstOfTwoMaxMs: number;
  /** A second page starts only while at least this much is left; the first of two keeps it free when it can. */
  secondPageMinLeftMs: number;
  /** Whether that minimum is checked again after the second page's reservation, just before it is sent. */
  secondPageRecheck: boolean;
}

/** 1.0.0 and 1.1.0: a native plugin's 3 s for /stream/*, timed from entry only. */
export const NATIVE_TIMING: Timing = {
  routeMs: STREAM_ROUTE_MS,
  followDeadline: false,
  searchMaxMs: STREAM_BUDGET_MS,
  fetchMaxMs: SINGLE_PAGE_FETCH_MS,
  firstOfTwoMaxMs: FIRST_OF_TWO_FETCH_MS,
  secondPageMinLeftMs: SECOND_PAGE_MIN_LEFT_MS,
  secondPageRecheck: false,
};

/**
 * 1.0.1 (ether.stremio): Ether gives /stream/* 20 s. A search works to the
 * deadline Ether sends, at most 15 s from entry, each fetch at most 8 s. A
 * second page needs 3 s left: DMM's feed took 2 to 2.7 s per page.
 */
export const ADDON_TIMING: Timing = {
  routeMs: 20_000,
  followDeadline: true,
  searchMaxMs: 15_000,
  fetchMaxMs: 8_000,
  firstOfTwoMaxMs: 8_000,
  secondPageMinLeftMs: 3_000,
  secondPageRecheck: true,
};

/**
 * When a search must be done: at most searchMaxMs after entry, and never
 * later than the route's deadline (or, when followed, Ether's deadline
 * header) less the return margin.
 */
export function searchEnd(t: Timing, entry: number, deadlineAt?: number): number {
  let end = Math.min(entry + t.searchMaxMs, entry + t.routeMs - RETURN_MARGIN_MS);
  if (t.followDeadline && deadlineAt !== undefined && Number.isFinite(deadlineAt)) end = Math.min(end, deadlineAt - RETURN_MARGIN_MS);
  return end;
}

/**
 * A fetch's cap given `left` ms until the search's end. The first of two
 * pages leaves the second page its minimum when both fit; otherwise it may
 * use what is left.
 */
export function fetchCap(t: Timing, left: number, firstOfTwo: boolean): number {
  if (!firstOfTwo) return Math.min(t.fetchMaxMs, left);
  const keep = left - t.secondPageMinLeftMs;
  return Math.min(t.firstOfTwoMaxMs, keep >= t.secondPageMinLeftMs ? keep : left);
}

/** Torznab errors for credentials (100) and a lapsed sponsorship (101): every request with the key fails. */
export const KEY_ERROR_CODES = new Set(["100", "101"]);
/** Torznab error for a live provider (TorBox here) with no key linked at DMM: only feeds naming it fail. */
export const NO_PROVIDER_KEY_CODE = "102";
/** Torznab error for the request limit, sent with HTTP 429 and Retry-After. */
export const RATE_ERROR_CODE = "500";

const TAG: Record<Service, string> = { rd: "RD", ad: "AD", tb: "TB" };
/** The `{imdb-tt…}` tag at the end of a DMM title (stripped from the shown title; 1.3.1 also reads its id). */
export const IMDB_SUFFIX = /\s*\{imdb-tt\d+\}\s*$/i;

export interface SearchTarget {
  type: "movie" | "series";
  imdb: string;
  season?: number;
  episode?: number;
}

/**
 * Parses a Stremio id: movie "tt123", series "tt123:1:2". Anything else is
 * null. Ether asks a season search (packs) as the season's first episode and
 * says so in its search hints: `season` with no `episode`. That search names
 * no episode, because DMM's `ep` leaves season packs out.
 */
export function parseTarget(type: string, id: string, extra: Record<string, string> = {}): SearchTarget | null {
  const parts = (id || "").trim().split(":");
  if (!/^tt\d{1,10}$/.test(parts[0])) return null;
  if (type === "movie") return parts.length === 1 ? { type, imdb: parts[0] } : null;
  if (type !== "series") return null;
  if (parts.length !== 3 || !/^\d{1,4}$/.test(parts[1]) || !/^\d{1,5}$/.test(parts[2])) return null;
  const season = Number(parts[1]);
  const episode = Number(parts[2]);
  if (episode < 1) return null;
  const seasonSearch = extra.season !== undefined && extra.season !== "" && (extra.episode === undefined || extra.episode === "");
  if (seasonSearch) return season > 0 ? { type, imdb: parts[0], season } : null;
  return { type, imdb: parts[0], season, episode };
}

/** The cached feed path naming the chosen services: /api/torznab/rd/ad/cached/api. */
export function feedPath(services: Service[]): string {
  const named = SERVICES.filter((s) => services.includes(s));
  return `/api/torznab/${named.join("/")}/cached/api`;
}

/**
 * The feed URL for one page. It never holds the key: that goes in the
 * x-api-key header. DMM normalizes the IMDb id either way; a movie search
 * sends the digits (as Radarr and Prowlarr do), a TV search the "tt" form (as
 * Sonarr does), zero padding kept.
 */
export function pageUrl(origin: string, services: Service[], t: SearchTarget, limit: number, offset: number): string {
  const p: Array<[string, string]> = [];
  if (t.type === "movie") {
    p.push(["t", "movie"], ["imdbid", t.imdb.slice(2)]);
  } else {
    p.push(["t", "tvsearch"], ["imdbid", t.imdb]);
    if (t.season !== undefined) p.push(["season", String(t.season)]);
    if (t.season !== undefined && t.episode !== undefined) p.push(["ep", String(t.episode)]);
  }
  p.push(["limit", String(limit)]);
  if (offset > 0) p.push(["offset", String(offset)]);
  return `${origin}${feedPath(services)}?${p.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

export function stripTitle(title: string): string {
  return title.replace(IMDB_SUFFIX, "").trim();
}

/** The services an item is cached on: the path's one service, or the item's cachedon kept to those asked. */
export function cachedServices(item: FeedItem, services: Service[]): Service[] {
  const named = SERVICES.filter((s) => services.includes(s));
  if (named.length === 1) return named;
  if (item.cachedOn === undefined) return [];
  const on = new Set(item.cachedOn.split(",").map((s) => s.trim().toLowerCase()));
  return named.filter((s) => on.has(s));
}

export function streamName(on: Service[]): string {
  const tags = SERVICES.filter((s) => on.includes(s)).map((s) => `[${TAG[s]}+]`);
  return tags.length > 0 ? `DMM ${tags.join(" ")}` : "DMM";
}

interface Collected {
  title: string;
  size: number;
  on: Set<Service>;
}

/**
 * Merges items by info hash (first title and size win; cached services are
 * joined). No seeder count is passed on: DMM's are synthetic (100 when
 * cached, 1 when not) and would skew Ether's ranking.
 */
export class StreamSet {
  private byHash = new Map<string, Collected>();

  constructor(private readonly cap: number, private readonly services: Service[]) {}

  get size(): number {
    return this.byHash.size;
  }

  has(infoHash: string): boolean {
    return this.byHash.has(infoHash);
  }

  add(items: FeedItem[]): void {
    for (const it of items) {
      if (!it.infoHash) continue;
      const on = cachedServices(it, this.services);
      const have = this.byHash.get(it.infoHash);
      if (have) {
        for (const s of on) have.on.add(s);
        if (!have.size && it.size) have.size = it.size;
        continue;
      }
      if (this.byHash.size >= this.cap) continue;
      const title = stripTitle(it.title);
      if (!title) continue;
      this.byHash.set(it.infoHash, { title, size: it.size, on: new Set(on) });
    }
  }

  streams(): StreamItem[] {
    const out: StreamItem[] = [];
    for (const [infoHash, c] of this.byHash) {
      const s: StreamItem = {
        infoHash,
        name: streamName([...c.on]),
        title: c.title,
      };
      if (c.size > 0) s.behaviorHints = { videoSize: c.size };
      out.push(s);
    }
    return out;
  }
}

export type PageOutcome =
  | { kind: "ok"; feed: ParsedFeed }
  | { kind: "rate"; retryHeaders?: Record<string, string> }
  | { kind: "key"; code: string; scope: "all" | "tb"; description: string }
  | {
      kind: "error";
      message: string;
      /** DMM's HTTP status when it was not 200. */
      status?: number;
      /** DMM's Torznab error code, as sent (untrusted: never shown as is). */
      errorCode?: string;
      /** A 200 whose body was not a Torznab feed. */
      notFeed?: boolean;
    };

/** Classifies one fetched page, as DMM's Torznab docs describe its answers. */
export function readPage(res: { status: number; headers?: Record<string, string>; body?: string }): PageOutcome {
  if (res.status === 429) return { kind: "rate", retryHeaders: res.headers };
  // DMM answers credential errors as XML with HTTP 200; a 401/403 is read the same way in case.
  if (res.status === 401 || res.status === 403) return { kind: "key", code: String(res.status), scope: "all", description: "" };
  if (res.status !== 200) return { kind: "error", message: `DMM answered HTTP ${res.status}.`, status: res.status };
  const feed = parseTorznab(res.body ?? "");
  if (feed.errorCode) {
    const description = feed.errorDescription ?? "";
    if (KEY_ERROR_CODES.has(feed.errorCode)) return { kind: "key", code: feed.errorCode, scope: "all", description };
    if (feed.errorCode === NO_PROVIDER_KEY_CODE) return { kind: "key", code: feed.errorCode, scope: "tb", description };
    if (feed.errorCode === RATE_ERROR_CODE) return { kind: "rate", retryHeaders: res.headers };
    return { kind: "error", message: `DMM returned error ${feed.errorCode}.`, errorCode: feed.errorCode };
  }
  if (feed.notFeed) return { kind: "error", message: "DMM answered, but not with a Torznab feed.", notFeed: true };
  return { kind: "ok", feed };
}

/** Whether another page is worth asking for after one that held `got` items. */
export function wantsNextPage(got: number, limit: number, offset: number, total: number | undefined, cap: number, collected: number): boolean {
  if (got < limit) return false;
  if (collected >= cap) return false;
  if (total !== undefined && offset >= total) return false;
  return offset < cap;
}

export function settingsReady(s: DmmSettings): boolean {
  return s.feedUrl !== "" && s.services.length > 0;
}
