// DMM cached torrents for Ether: routes and their flow.

import { plugin, type PluginContext, type PluginInstance } from "./sdk/router.ts";
import type {
  DebridCacheHintsRequest,
  DebridCacheHintsResponse,
  HealthResponse,
  Manifest,
  MaybePromise,
  RawRequest,
  RawResponse,
  StreamResponse,
  TestResponse,
} from "./sdk/types.ts";
import type { EtherHost, HostFetchManyResult } from "./sdk/host.ts";
import { DEFAULT_SETTINGS, DMM_HOST, SECRET_KEY, normalizeSettings, validateSettings, type DmmSettings } from "./config.ts";
import {
  MIN_FETCH_MS,
  NATIVE_TIMING,
  PAGE_SIZE,
  RETURN_MARGIN_MS,
  StreamSet,
  fetchCap,
  searchEnd,
  pageUrl,
  parseTarget,
  readPage,
  settingsReady,
  wantsNextPage,
  type PageOutcome,
  type SearchTarget,
  type Timing,
  IMDB_SUFFIX,
} from "./feed.ts";
import { SEASON_MAX_ROWS, SeasonCache, SeasonPick, cacheable, pageComplete, seasonCacheKey, seasonRowsFor, type SeasonPage } from "./season.ts";
import { parseTorznab, type FeedItem, type ParsedFeed } from "./torznab.ts";
import { strictCheck, type RawItem } from "./strict.ts";
import { PLAY_HINTS_TIMING, SERVICE_TO_KIND, hintsEnd, hintsFetchMs, plan, readAvailability, type HintsTiming } from "./hints.ts";
import {
  KEY_ERROR_BACKOFF_MS,
  Limiter,
  TOKEN_MARGIN_MS,
  keyId,
  poolIsOne,
  readRateHeaders,
  retryAfterMs,
  type KeyScope,
  type Lane,
  type Refusal,
} from "./limiter.ts";

const ACCEPT_XML = "application/rss+xml, application/xml, text/xml";
/** A fixed, harmless movie search for the settings test. */
const TEST_TARGET: SearchTarget = { type: "movie", imdb: "tt0133093" };
/** Ether's deadline for /ether/test calls (a native plugin's; 1.0.1 gets more and keeps to this). */
const TEST_ROUTE_MS = 15_000;

export interface DmmOptions {
  manifest: Manifest;
  /** Register the cache-hints route (1.1.0, 1.2.0). 1.0.0 and 1.0.1 leave it out, so a POST to it is 404. */
  cacheHints: boolean;
  /** How searches and the settings test's fetch are timed (feed.ts); 1.0.0 and 1.1.0 use NATIVE_TIMING. */
  timing?: Timing;
  /** How the cache-hints route is timed (hints.ts); 1.1.0 uses PLAY_HINTS_TIMING, 1.2.0 SEARCH_HINTS_TIMING. */
  hintsTiming?: HintsTiming;
  /**
   * 1.3.0 (ether.contributes.source.season): a season lookup that gets no
   * rows because DMM refused it or failed answers one error status instead
   * of an empty answer, so Ether's episode pin drawer reads the failure once
   * for the whole season. A rate limit (DMM's or the minute's budget) stays
   * an empty answer: a 429 would pause every lookup of the plugin at Ether.
   */
  seasonAnswers?: boolean;
  /**
   * 1.3.1 (Ether v0.3.32), season lookups only: where 1.3.0 ends after its
   * first page in a failure that may pass (a 5xx, DMM unreachable, not a
   * feed, a cut page, 429, a timeout, the deadline, the minute's budget or
   * reserve), the streams of the intact pages this lookup read before the
   * first gap (`prefix`) are answered with `"incomplete": true` instead of
   * 1.3.0's 503. Ether shows them and asks again next time; 1.3.0's 503 was
   * not kept either. Only when Ether sends hostApiVersion 2 or later; every
   * other answer, and every lookup on an older Ether, is 1.3.0's.
   */
  incompleteAnswers?: boolean;
  /** Clock in ms (tests replace it). */
  now?: () => number;
  /** Host client (tests pass the SDK mock host). */
  host?: EtherHost;
}

export interface DmmPlugin {
  instance: PluginInstance<DmmSettings>;
  handle(req: RawRequest): MaybePromise<RawResponse>;
}

/**
 * Why a lookup got nothing from DMM: a rate limit, a refused key, Ether
 * blocking the request (DMM's host set up as an indexer), a timeout, DMM
 * saying it has no such title (HTTP 404, Torznab 300), a failure that may
 * pass (DMM unreachable, a 5xx, a page that is no feed, Torznab 900), or
 * DMM rejecting the request otherwise. `message` is health's text.
 */
interface Failure {
  why: "rate" | "key" | "block" | "timeout" | "miss" | "unavailable" | "error";
  message: string;
}

/** A season lookup's failure as Ether reads an add-on's error (the SDK router answers its status, code and message). */
interface SeasonError {
  status: number;
  code: string;
  message: string;
}

/** Why the last search came back short, for health. Cleared by a search that works. */
interface Problem {
  message: string;
  at: number;
}

async function sponsorKey(ctx: PluginContext<DmmSettings>): Promise<string> {
  try {
    const k = await ctx.ether.secret.get(SECRET_KEY);
    return typeof k === "string" ? k.trim() : "";
  } catch {
    // Not saved, revoked or unavailable: the plugin is not configured.
    return "";
  }
}

/** DMM's error text, made safe to show: one line, short, never the key. */
function safeDescription(desc: string, key: string): string {
  let s = (desc || "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (key) s = s.split(key).join("…");
  return s.length > 100 ? s.slice(0, 100) + "…" : s;
}

/**
 * The SDK hands a handler an empty settings object when Ether could not read
 * the plugin's settings (a read that works is merged over the defaults, so it
 * always has keys). Defaults are not the owner's choice: nothing is sent then.
 */
function settingsUnread(ctx: PluginContext<DmmSettings>): boolean {
  const s = ctx.settings as unknown;
  return !s || typeof s !== "object" || Object.keys(s as object).length === 0;
}

const SETTINGS_UNREAD = "Ether could not read this plugin's settings, so nothing is sent to DMM.";

/**
 * The header 1.3.1's handler carries Ether's hostApiVersion in (the vendored
 * SDK router does not pass it to a route). Set only from the call; one sent
 * by anyone else is removed.
 */
const HOST_API_HEADER = "x-dmm-host-api-version";

/** Whether the calling Ether reads `"incomplete": true`: hostApiVersion 2 came with v0.3.32, the release that added it. */
function hostReadsIncomplete(ctx: PluginContext<DmmSettings>): boolean {
  try {
    for (const [k, v] of Object.entries(ctx.headers ?? {})) if (k.toLowerCase() === HOST_API_HEADER) return Number(v) >= 2;
  } catch {
    // unreadable headers: an older Ether's answer
  }
  return false;
}

/** 1.3.1: a failure that may pass (a timeout, DMM failing or a cut page, a rate limit or the plugin's own budget). */
function transient(f: Failure): boolean {
  return f.why === "timeout" || f.why === "unavailable" || f.why === "rate";
}

/**
 * When the call must have answered: Ether's X-Ether-Deadline for it when it
 * sends one (whole seconds, never later than the real deadline), else the
 * route's deadline from the handler's first statement; less the return margin.
 */
function callEnd(ctx: PluginContext<DmmSettings>, entry: number, routeMs: number): number {
  const at = deadlineAt(ctx);
  return Math.min(entry + routeMs, at ?? Infinity) - RETURN_MARGIN_MS;
}

/**
 * Ether's X-Ether-Deadline for the call, in ms; undefined when missing or
 * unreadable. Ether gives it in whole seconds, or to the millisecond on a
 * search-time hints ask; either way never later than the real deadline.
 */
function deadlineAt(ctx: PluginContext<DmmSettings>): number | undefined {
  let end: number | undefined;
  for (const [k, v] of Object.entries(ctx.headers ?? {})) {
    if (k.toLowerCase() !== "x-ether-deadline") continue;
    const at = Date.parse(String(v));
    if (Number.isFinite(at)) end = Math.min(end ?? at, at);
  }
  return end;
}

function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19) + " UTC";
}

function isIndexerBlock(e: unknown): boolean {
  return /configured indexer/i.test(String((e as { message?: unknown } | null)?.message ?? ""));
}

const INDEXER_BLOCK = `Ether blocks this plugin's requests because ${DMM_HOST} is also set up as an indexer; remove that indexer to use the plugin.`;

/** The feed without any row whose title, hash or cachedon holds `key` (1.3.0). */
function withoutKey(feed: ParsedFeed, key: string): ParsedFeed {
  if (!key) return feed;
  const has = (v: string | undefined) => v !== undefined && v.includes(key);
  const items = feed.items.filter((it) => !has(it.title) && !has(it.infoHash) && !has(it.cachedOn));
  return items.length === feed.items.length ? feed : { ...feed, items };
}

/** torznab.ts reads at most this much of a page (1.3.0); a longer one is never part of a flagged answer. */
const PREFIX_MAX_CHARS = 4 * 1024 * 1024;

const sameItem = (a: FeedItem, b: FeedItem) =>
  a.title === b.title && a.infoHash === b.infoHash && a.size === b.size && a.cachedOn === b.cachedOn;

/**
 * 1.3.1: one page's verdict for a flagged season answer, the only one
 * `prefix` and the stored first page use. The page must be in the strict
 * reader's language (strict.ts, with the offset asked for) with its one
 * total, and torznab.ts must read the same total and the same items; a
 * page cut short is bad. With `imdb` (the id looked up), an item naming
 * another IMDb id (see idsNamed) makes the page
 * bad. Then: "full" (exactly `limit` items, not past the total) or "last"
 * (fewer, ending exactly at the total); anything else is "bad". `rows` are
 * torznab.ts's; `total` is the strict reader's.
 */
export type PageVerdict = { kind: "bad"; reason: string } | { kind: "full" | "last"; rows: FeedItem[]; total: number };

/** An IMDb id's number: "tt" and leading zeros dropped; undefined when it is not one. */
const imdbNumber = (v: string): string | undefined => /^\s*(?:tt)?0*(\d{1,12})\s*$/i.exec(v)?.[1];

/**
 * Every IMDb id an item names, as written: imdb / imdbid torznab:attrs and
 * child elements (the reader collects them), and the `{imdb-tt…}` tag of
 * its title as 1.3.0 reads it, which 1.3.0 strips from the shown title
 * (IMDB_SUFFIX, the same recogniser). A
 * title holding `{imdb-` anywhere else, or more than once, gives a value
 * that is no id, so the page is a gap (fail closed).
 */
function idsNamed(it: RawItem, title: string): string[] {
  const tags = title.match(/\{imdb-/gi)?.length ?? 0;
  if (tags === 0) return it.imdb;
  const tag = tags === 1 ? IMDB_SUFFIX.exec(title) : null;
  return [...it.imdb, tag ? (/tt\d+/i.exec(tag[0]) as RegExpExecArray)[0] : "{imdb-"];
}

export function pageVerdict(body: string | undefined, offset: number, limit: number, imdb?: string): PageVerdict {
  const bad = (reason: string): PageVerdict => ({ kind: "bad", reason });
  if (typeof body !== "string") return bad("no-feed");
  if (body.length > PREFIX_MAX_CHARS) return bad("too-large");
  const strict = strictCheck(body, offset);
  if ("bad" in strict) return bad(strict.bad);
  const n = strict.items.length;
  if (strict.total === undefined) return bad("no-response");
  const total = strict.total;
  const read = parseTorznab(body);
  if (read.total !== total) return bad("total-mismatch");
  const rows = read.items;
  if (rows.length !== n || rows.some((it, i) => !sameItem(it, strict.items[i]))) return bad("items-mismatch");
  if (imdb !== undefined) {
    const want = imdbNumber(imdb);
    if (want === undefined || strict.raw.some((it, i) => idsNamed(it, rows[i].title).some((v) => imdbNumber(v) !== want))) return bad("other-title");
  }
  if (n === limit && offset + limit <= total) return { kind: "full", rows, total };
  if (n < limit && offset + n === total) return { kind: "last", rows, total };
  return bad(n < limit ? "short" : n > limit ? "over-limit" : "past-total");
}

/** A season page for `prefix`: where it starts, the limit asked, and DMM's body (unset for a failure). */
export interface PrefixPage {
  offset: number;
  limit: number;
  body?: string;
}

/**
 * 1.3.1: the rows a season lookup cut short may answer, flagged. Pages in
 * offset order from the first (or from a kept first page whose verdict
 * passed); the first must be "full", and every page must carry the
 * first page's total. A "full" page gives its rows and the run goes on; a
 * "last" page gives its rows and ends it; anything else ends it
 * before that page. Nothing after the first gap is read. The rows are
 * without the key (as 1.3.0 keeps them).
 */
export function prefix(
  pages: readonly PrefixPage[],
  key: string,
  kept?: { rows: FeedItem[]; total?: number; limit: number },
  judge: (p: PrefixPage) => PageVerdict = (p) => pageVerdict(p.body, p.offset, p.limit),
): FeedItem[] {
  const rows: FeedItem[] = kept ? [...kept.rows] : [];
  let total = kept?.total;
  let at = kept ? kept.limit : 0;
  for (const p of pages) {
    if (p.offset !== at) break;
    let v = judge(p);
    if (v.kind !== "bad" && total !== undefined && v.total !== total) v = { kind: "bad", reason: "total-change" };
    if (v.kind === "bad" || (at === 0 && v.kind !== "full")) break;
    total = v.total;
    rows.push(...withoutKey({ items: v.rows }, key).items);
    if (v.kind !== "full") break;
    at += p.limit;
  }
  return rows;
}

/**
 * Feed requests a season lookup (1.3.0) leaves in the minute for episode
 * and film lookups before it reads past its first page.
 */
export function seasonReserve(feedPerMinute: number): number {
  return Math.max(4, Math.ceil(feedPerMinute / 4));
}

/** Fixed words for DMM's Torznab error codes (1.3.0): what DMM sent is never shown. */
const TORZNAB_TEXT: Record<string, string> = {
  "200": "DMM said the search lacked a parameter (Torznab error 200).",
  "201": "DMM said a search parameter was wrong (Torznab error 201).",
  "202": "DMM does not offer this search (Torznab error 202).",
  "203": "DMM does not offer this search (Torznab error 203).",
  "300": "DMM has no such title (Torznab error 300).",
  "900": "DMM reported an error of its own (Torznab error 900).",
  "910": "DMM's API is turned off (Torznab error 910).",
};
const UNKNOWN_ERROR = "DMM returned an error this plugin does not know.";

/**
 * A page's error in fixed words (1.3.0): a known Torznab code's own text,
 * any other code one fixed text, an HTTP status only as a number. Nothing
 * DMM wrote is passed on.
 */
function fixedErrorText(out: Extract<PageOutcome, { kind: "error" }>): string {
  if (out.errorCode !== undefined) return Object.hasOwn(TORZNAB_TEXT, out.errorCode) ? TORZNAB_TEXT[out.errorCode] : UNKNOWN_ERROR;
  if (out.status !== undefined) return Number.isInteger(out.status) && out.status >= 100 && out.status <= 599 ? `DMM answered HTTP ${out.status}.` : "DMM answered with an HTTP error.";
  return out.notFeed ? "DMM answered, but not with a Torznab feed." : UNKNOWN_ERROR;
}

function keyMessage(code: string, scope: KeyScope): string {
  return scope === "tb"
    ? `DMM has no TorBox key linked to your account (error ${code}), so every feed request that includes TorBox fails`
    : `DMM refused the sponsor key (error ${code})`;
}

export function createDmm(opts: DmmOptions): DmmPlugin {
  const now = opts.now ?? (() => Date.now());
  const timing = opts.timing ?? NATIVE_TIMING;
  const hintsTiming = opts.hintsTiming ?? PLAY_HINTS_TIMING;
  const limiter = new Limiter({ marginMs: hintsTiming.rateHeaders ? TOKEN_MARGIN_MS : 0 });
  let problem: Problem | null = null;

  /** A page's error as health and answers show it: 1.3.0 in fixed words only, earlier versions as before. */
  const errorText = (out: Extract<PageOutcome, { kind: "error" }>): string => (opts.seasonAnswers ? fixedErrorText(out) : out.message);

  const note = (message: string): void => {
    problem = { message, at: now() };
  };

  /** Health's words for a limiter refusal. */
  const refusalText = (r: Refusal): string => {
    switch (r.reason) {
      case "pool":
        return "Set this plugin's instance pool to 1; nothing is sent to DMM until then.";
      case "kv":
        return "Plugin storage is unavailable, so nothing is sent to DMM.";
      case "state":
        return "The plugin's rate record was damaged and has been reset; sending resumes within a minute.";
      case "key":
        return `${keyMessage(r.code, r.scope)}; ${r.scope === "tb" ? "those searches pause" : "requests pause"} until ${clock(r.until)}.`;
      case "rate":
        return `DMM asked to slow down; searches resume at ${clock(r.until)}.`;
      case "full":
        return `This minute's DMM feed limit is used up; searches resume at ${clock(r.until)}.`;
    }
  };

  /** One search's fixed inputs. */
  interface Lookup {
    ctx: PluginContext<DmmSettings>;
    s: DmmSettings;
    key: string;
    id: string;
    torbox: boolean;
    /** When everything must be done (feed.ts searchEnd). */
    end: number;
    /** The limiter's last refusal of a reservation for this lookup. */
    refused?: Refusal;
    /** 1.3.1, a call from an Ether that reads the flag: what 1.3.0's flow passed through, for after its answer. */
    trail?: Trail;
  }

  /**
   * 1.3.1, marked calls: references 1.3.0's own flow leaves here as it goes
   * (it reads nothing from them and does no work for them), used only after
   * its answer is settled.
   */
  interface Trail {
    /** Season pages this call fetched, by offset, with the host's answer and 1.3.0's reading of it. */
    pages: Array<{ offset: number; limit: number; answer: Answer; got: { feed: ParsedFeed } | { fail: Failure } }>;
    /** Where the last wave's pages start in `pages`. */
    wave?: number;
    /** The kept first page 1.3.0 started from. */
    kept?: SeasonPage;
    /** 1.3.0 ended after its first page (a wave that could not start or failed, not a miss). */
    late?: boolean;
  }

  /** A sent request: DMM's answer, or the host's error for it. */
  type Answer = { res: { status: number; headers?: Record<string, string>; body?: string } } | { error: unknown };
  const bodyOf = (a: Answer): string | undefined => ("res" in a ? a.res.body ?? "" : undefined);

  /** Season pages in this instance's memory (season.ts). */
  const seasons = new SeasonCache();
  /** 1.3.0: whole seasons as read by a season lookup (every page), same keys and lifetime; only complete ones. */
  const wholeSeasons = new SeasonCache();
  const seasonKey = (l: Lookup, imdb: string, season: number) => seasonCacheKey(l.key, l.s.feedUrl, l.s.services, imdb, season);

  /** DMM's own counters from these answers' headers, kept for the lane's next reservation (1.2.0; older versions ignore them). No KV here. */
  function counted(lane: Lane, headers: Array<Record<string, string> | undefined>): void {
    if (hintsTiming.rateHeaders) limiter.observe(lane, headers, now());
  }
  const headersOf = (a: Answer | undefined) => (a && "res" in a ? a.res.headers : undefined);
  /**
   * Whether a refusal for rate came with DMM's valid counters (1.2.0),
   * whatever they say is left: they are counted, so the lane waits for its
   * oldest row to free a place, not for a fixed pause. Anything else keeps
   * the Retry-After pause.
   */
  const counts = (headers: Record<string, string> | undefined): boolean =>
    hintsTiming.rateHeaders && readRateHeaders(headers, now()) !== null;

  /** Reserves one feed request; null when the limiter refuses (health reads its refusals itself, except a KV write failure). */
  async function reserve(l: Lookup): Promise<{ at: number } | null> {
    const adm = await limiter.reserveFeed(l.ctx.ether, l.id, now(), { perMinute: l.s.feedPerMinute, torbox: l.torbox });
    if (adm.ok) return adm;
    l.refused = adm;
    if (adm.reason === "kv") note(refusalText(adm));
    return null;
  }

  const feedRequest = (l: Lookup, url: string, timeoutMs: number) => ({ url, headers: { Accept: ACCEPT_XML, "x-api-key": l.key }, timeoutMs });

  async function fetchOne(l: Lookup, url: string, timeoutMs: number): Promise<Answer> {
    try {
      return { res: await l.ctx.ether.http.fetch(feedRequest(l, url, timeoutMs)) };
    } catch (e) {
      return { error: e };
    }
  }

  /** All requests at once (an episode's two, a season's further pages); each answer in order. */
  async function fetchAll(l: Lookup, urls: string[], timeoutMs: number): Promise<Answer[]> {
    let got: HostFetchManyResult[];
    try {
      got = await l.ctx.ether.http.fetchMany(urls.map((u) => feedRequest(l, u, timeoutMs)), { concurrency: urls.length });
    } catch (e) {
      return urls.map(() => ({ error: e }));
    }
    return urls.map((_, i) => {
      const a = got?.[i];
      if (!a || a.error || typeof a.status !== "number") return { error: a?.error ?? { code: "host_error" } };
      return { res: a };
    });
  }

  /** Reads one answer as DMM documents them and applies the pauses it asks for: the feed, or why it failed (for health). */
  async function read(l: Lookup, a: Answer): Promise<{ feed: ParsedFeed } | { fail: Failure }> {
    if ("error" in a) {
      const code = (a.error as { code?: unknown } | null)?.code;
      if (isIndexerBlock(a.error)) return { fail: { why: "block", message: INDEXER_BLOCK } };
      return { fail: code === "timeout" ? { why: "timeout", message: "DMM did not answer a search in time." } : { why: "unavailable", message: "Could not reach DMM." } };
    }
    const out = readPage(a.res);
    switch (out.kind) {
      case "ok":
        // 1.3.0: a row that carries the sponsor key anywhere is dropped before it is kept or answered.
        return { feed: opts.seasonAnswers ? withoutKey(out.feed, l.key) : out.feed };
      case "rate": {
        if (counts(out.retryHeaders)) return { fail: { why: "rate", message: "DMM answered that this minute's feed limit is used up." } };
        const until = now() + retryAfterMs(out.retryHeaders, now());
        await limiter.pauseRate(l.ctx.ether, ["feed"], until, now());
        return { fail: { why: "rate", message: `DMM asked to slow down; searches resume at ${clock(until)}.` } };
      }
      case "key": {
        const until = now() + KEY_ERROR_BACKOFF_MS;
        await limiter.pauseKey(l.ctx.ether, l.id, until, out.code, out.scope);
        return { fail: { why: "key", message: `${keyMessage(out.code, out.scope)}; searches pause until ${clock(until)}.` } };
      }
      default: {
        const miss = out.status === 404 || out.errorCode === "300";
        const passing = (out.status ?? 0) >= 500 || out.notFeed === true || out.errorCode === "900";
        return { fail: { why: miss ? "miss" : passing ? "unavailable" : "error", message: errorText(out) } };
      }
    }
  }

  /**
   * A limiter refusal as a season lookup's failure (1.3.0): a refused key's
   * pause is the key's error; DMM's pause, the minute's budget and a damaged
   * record are a rate limit; storage that cannot be read a failure that may
   * pass. A pool other than 1 is none: the plugin is not set up, and the
   * lookup answers empty, as with no key.
   */
  function refusalFailure(r: Refusal): Failure | undefined {
    switch (r.reason) {
      case "key":
        return { why: "key", message: refusalText(r) };
      case "rate":
      case "full":
      case "state":
        return { why: "rate", message: refusalText(r) };
      case "kv":
        return { why: "unavailable", message: refusalText(r) };
      default:
        return undefined;
    }
  }

  /**
   * A season lookup's failure as one error answer (1.3.0), in the codes
   * Ether reads (route_failure.go). A lookup that could not be completed is
   * 503 with no Retry-After: `rate_limited` for a rate limit (DMM's 429, the
   * minute's budget, the reserve kept for episode and film lookups),
   * `upstream_unavailable` for a failure or a timeout on any page or the
   * deadline cutting it short. Ether neither pauses the plugin's lookups nor
   * keeps such an answer. A refused key stays 502 `auth`, Ether's own block
   * 502 `invalid_settings`. A confirmed miss is none: an empty answer.
   */
  function seasonError(f: Failure): SeasonError | undefined {
    switch (f.why) {
      case "miss":
        return undefined;
      case "rate":
        return { status: 503, code: "rate_limited", message: f.message };
      case "key":
        return { status: 502, code: "auth", message: f.message };
      case "block":
        return { status: 502, code: "invalid_settings", message: f.message };
      default:
        return { status: 503, code: "upstream_unavailable", message: f.message };
    }
  }

  /**
   * A movie, a season-0 episode, or a season search (Ether's pack search):
   * one page and, while the cap and time allow, a second. A season search's
   * first page is the shared season page: taken from the cache when it is
   * there (no request), else fetched with 100 rows and cached.
   */
  async function pagedLookup(l: Lookup, target: SearchTarget, set: StreamSet): Promise<void> {
    const seasonPage = target.type === "series" && target.episode === undefined && target.season !== undefined;
    const ck = seasonPage ? seasonKey(l, target.imdb, target.season as number) : "";
    const single = l.s.resultCap <= PAGE_SIZE;
    let offset = 0;
    // Every way out of this loop keeps what was collected: this source never fails a search.
    for (let page = 0; page < 2; page++) {
      if (page === 0 && seasonPage) {
        const hit = seasons.get(ck, now());
        if (hit) {
          set.add(hit.rows);
          offset = hit.rows.length;
          if (!wantsNextPage(hit.rows.length, hit.limit, offset, hit.total, l.s.resultCap, set.size)) break;
          continue;
        }
      }
      if (page > 0 && l.end - now() < timing.secondPageMinLeftMs) break;
      const limit = page === 0 && seasonPage ? PAGE_SIZE : Math.min(PAGE_SIZE, l.s.resultCap - offset);
      if (limit <= 0) break;
      const firstOfTwo = page === 0 && !single;
      const left = () => fetchCap(timing, l.end - now(), firstOfTwo);
      if (left() < MIN_FETCH_MS) break;
      const adm = await reserve(l);
      if (!adm) break;
      const timeoutMs = left();
      // The reservation's storage round trip can take the second page below its minimum (1.0.1).
      const late = page > 0 && timing.secondPageRecheck && l.end - now() < timing.secondPageMinLeftMs;
      if (late || timeoutMs < MIN_FETCH_MS) {
        limiter.complete("feed", adm.at, 1, now()); // reserved, not sent
        break;
      }
      const answer = await fetchOne(l, pageUrl(l.s.feedUrl, l.s.services, target, limit, offset), timeoutMs);
      limiter.complete("feed", adm.at, 1, now());
      counted("feed", [headersOf(answer)]);
      const got = await read(l, answer);
      if ("fail" in got) {
        note(got.fail.message);
        break;
      }
      problem = null;
      const items = got.feed.items;
      if (page === 0 && seasonPage && cacheable(got.feed)) seasons.put(ck, { rows: items, total: got.feed.total, limit }, now());
      set.add(items);
      offset += items.length;
      if (!wantsNextPage(items.length, limit, offset, got.feed.total, l.s.resultCap, set.size)) break;
    }
  }

  /**
   * A season lookup in 1.3.0, the whole season's answer in Ether's episode
   * pin drawer: the season page (kept or fetched), then DMM's further pages
   * of 100 up to SEASON_MAX_ROWS, fetched together in waves. DMM's total only
   * sizes a wave (it can be low and can grow from page to page); the season
   * is read whole when every page asked for arrived and the last one by
   * offset was not full, or the bound was reached. All or nothing: rows, or
   * why the season could not be read whole. Only a miss on the first page
   * answers no rows. 1.3.1 (l.trail): only references are left on the
   * trail, and `late` marks where 1.3.0 ends after its first page; the flag
   * is decided after this returns (seasonAfter).
   */
  async function seasonLookup(l: Lookup, target: SearchTarget): Promise<{ rows: FeedItem[] } | { fail: Failure }> {
    const season = target.season as number;
    const ck = seasonKey(l, target.imdb, season);
    const whole = wholeSeasons.get(ck, now());
    if (whole) return { rows: whole.rows };
    const cut = (): { fail: Failure } => ({ fail: { why: "timeout", message: "A season search ran out of time before DMM's last page." } });
    // A page that is not a whole document (cut off mid-feed) leaves the season unread: interrupted.
    const cutOff = (): { fail: Failure } => {
      const message = "DMM's answer was cut off before the end of the feed.";
      note(message);
      return { fail: { why: "unavailable", message } };
    };
    const unreserve = (adms: Array<{ at: number }>) => {
      for (const a of adms) limiter.complete("feed", a.at, 1, now()); // reserved, not sent
    };
    /** 1.3.1: marks 1.3.0's ending after its first page; returns it unchanged. */
    const late = (out: { fail: Failure }): { fail: Failure } => {
      if (l.trail) l.trail.late = true;
      return out;
    };

    // The first page: kept (with its raw item count; without it a full page
    // cannot be told from a short one, so it is fetched again) or fetched.
    let rows: FeedItem[];
    let raw: number;
    let limit: number;
    let total: number | undefined;
    /** Whether every page read was a whole document (season.ts cacheable). */
    let complete = true;
    const kept = seasons.get(ck, now());
    if (kept?.raw !== undefined) {
      if (l.trail) l.trail.kept = kept;
      rows = kept.rows;
      raw = kept.raw;
      limit = kept.limit;
      total = kept.total;
    } else {
      limit = PAGE_SIZE;
      // A full first page may need a wave after it: keep time back for one when it fits.
      const left = () => fetchCap(timing, l.end - now(), true);
      if (left() < MIN_FETCH_MS) return cut();
      const adm = await reserve(l);
      if (!adm) {
        // Health reads the limiter's refusals itself.
        const f = l.refused && refusalFailure(l.refused);
        return f ? { fail: f } : { rows: [] };
      }
      const timeoutMs = left();
      if (timeoutMs < MIN_FETCH_MS) {
        unreserve([adm]);
        return cut();
      }
      const answer = await fetchOne(l, pageUrl(l.s.feedUrl, l.s.services, target, limit, 0), timeoutMs);
      limiter.complete("feed", adm.at, 1, now());
      counted("feed", [headersOf(answer)]);
      const got = await read(l, answer);
      if ("fail" in got) {
        if (got.fail.why === "miss") {
          // DMM has no such title: an answer, not a failure.
          problem = null;
          return { rows: [] };
        }
        note(got.fail.message);
        return { fail: got.fail };
      }
      if (got.feed.wellFormed !== true) return cutOff();
      if (l.trail) l.trail.pages.push({ offset: 0, limit, answer, got });
      problem = null;
      rows = got.feed.items;
      raw = got.feed.rawItems ?? rows.length;
      total = got.feed.total;
      if (cacheable(got.feed)) {
        const entry = seasons.put(ck, { rows, total, limit, raw }, now());
        if (l.trail) entry.first = answer;
      } else complete = false;
    }
    rows = [...rows];
    /** DMM's raw items read, titled or not. */
    let seen = raw;
    /** Where the next page starts: every page so far was full. */
    let next = limit;
    // Paging counts DMM's raw items, titled or not: a page of 100 with a row
    // left out is still full. A first page that is not full is the season.
    let more = raw >= limit && next < SEASON_MAX_ROWS;

    while (more) {
      // The wave: up to DMM's total when it says more is there, else one
      // page; never past the bound. A total that is low or drifts only
      // sizes the wave: a full last page asks for the next one.
      const upTo = Math.min(SEASON_MAX_ROWS, Math.max(next + PAGE_SIZE, total ?? 0));
      const offsets: number[] = [];
      for (let o = next; o < upTo; o += PAGE_SIZE) offsets.push(o);
      if (l.end - now() < timing.secondPageMinLeftMs) return late(cut());
      // Start the wave only if it leaves the reserve for episode and film lookups in this minute.
      let room: number;
      try {
        room = await limiter.feedRoom(l.ctx.ether, now(), l.s.feedPerMinute);
      } catch {
        return late({ fail: { why: "unavailable", message: refusalText({ ok: false, reason: "kv" }) } });
      }
      if (room - offsets.length < seasonReserve(l.s.feedPerMinute)) {
        return late({ fail: { why: "rate", message: "A season search needs more of this minute's DMM feed limit than is left beside what episode and movie searches keep." } });
      }
      const adms: Array<{ at: number }> = [];
      for (let i = 0; i < offsets.length; i++) {
        const adm = await reserve(l);
        if (!adm) {
          unreserve(adms);
          const f = l.refused && refusalFailure(l.refused);
          return f ? late({ fail: f }) : { rows: [] };
        }
        adms.push(adm);
      }
      const last = offsets[offsets.length - 1];
      // A wave that may not be the last keeps time back for one more when it fits.
      const timeoutMs = fetchCap(timing, l.end - now(), last + PAGE_SIZE < SEASON_MAX_ROWS);
      if ((timing.secondPageRecheck && l.end - now() < timing.secondPageMinLeftMs) || timeoutMs < MIN_FETCH_MS) {
        unreserve(adms);
        return late(cut());
      }
      const limits = offsets.map((o) => Math.min(PAGE_SIZE, SEASON_MAX_ROWS - o));
      const urls = offsets.map((o, i) => pageUrl(l.s.feedUrl, l.s.services, target, limits[i], o));
      const answers = offsets.length === 1 ? [await fetchOne(l, urls[0], timeoutMs)] : await fetchAll(l, urls, timeoutMs);
      for (const a of adms) limiter.complete("feed", a.at, 1, now());
      counted("feed", answers.map(headersOf));
      // Every answer is read (each applies the pause it asks for); the first failure by offset answers.
      const feeds: ParsedFeed[] = [];
      let failed: Failure | undefined;
      if (l.trail) l.trail.wave = l.trail.pages.length;
      for (let i = 0; i < answers.length; i++) {
        const a = answers[i];
        const got = await read(l, a);
        if (l.trail) l.trail.pages.push({ offset: offsets[i], limit: limits[i], answer: a, got });
        if ("fail" in got) failed ??= got.fail;
        else if (got.feed.wellFormed !== true) failed ??= { why: "unavailable", message: "DMM's answer was cut off before the end of the feed." };
        else feeds.push(got.feed);
      }
      if (failed) {
        note(failed.message);
        // A later page DMM no longer knows: the season could not be read whole.
        if (failed.why === "miss") return { fail: { why: "unavailable", message: failed.message } };
        return late({ fail: failed });
      }
      problem = null;
      feeds.forEach((feed, i) => {
        rows.push(...feed.items);
        if (!cacheable(feed)) complete = false;
        seen += feed.rawItems ?? feed.items.length;
        if (feed.total !== undefined) total = Math.max(total ?? 0, feed.total);
        if (i === feeds.length - 1) raw = feed.rawItems ?? feed.items.length;
      });
      next = last + limits[limits.length - 1];
      more = raw >= limits[limits.length - 1] && next < SEASON_MAX_ROWS;
    }
    if (complete) wholeSeasons.put(ck, { rows, total, limit: PAGE_SIZE, raw: seen }, now());
    return { rows };
  }

  /**
   * An episode of season S > 0, from two answers merged by hash: DMM's
   * episode search (which leaves packs out) and the season's first page
   * (season.ts keeps its exact hits and the packs covering S). Exact hits come
   * first, then packs; the cap applies to the merge. Cold, both requests go
   * out together, each reserved first; with room for one, the episode request
   * alone. With the season page cached: a complete page answers alone, a
   * truncated one with the episode request. One page each, no second.
   */
  async function episodeLookup(l: Lookup, target: SearchTarget, set: StreamSet): Promise<void> {
    const season = target.season as number;
    const episode = target.episode as number;
    const ck = seasonKey(l, target.imdb, season);
    const cached = seasons.get(ck, now());
    const fromSeason = (rows: FeedItem[]) => {
      const { hits, packs } = seasonRowsFor(rows, season, episode);
      set.add(hits);
      set.add(packs);
    };
    if (cached && pageComplete(cached)) {
      fromSeason(cached.rows);
      return;
    }
    const left = () => fetchCap(timing, l.end - now(), false);
    const epAdm = left() >= MIN_FETCH_MS ? await reserve(l) : null;
    // The first reservation's storage round trip can use up the time: check again before the second.
    const seasonAdm = epAdm && !cached && left() >= MIN_FETCH_MS ? await reserve(l) : null;
    let answers: Answer[] = [];
    if (epAdm) {
      const timeoutMs = left();
      if (timeoutMs >= MIN_FETCH_MS) {
        const epUrl = pageUrl(l.s.feedUrl, l.s.services, target, Math.min(PAGE_SIZE, l.s.resultCap), 0);
        if (seasonAdm) {
          const seasonUrl = pageUrl(l.s.feedUrl, l.s.services, { type: "series", imdb: target.imdb, season }, PAGE_SIZE, 0);
          answers = await fetchAll(l, [epUrl, seasonUrl], timeoutMs);
        } else {
          answers = [await fetchOne(l, epUrl, timeoutMs)];
        }
      }
      // Sent and answered, or reserved and not sent: both count from now.
      limiter.complete("feed", epAdm.at, 1, now());
      if (seasonAdm) limiter.complete("feed", seasonAdm.at, 1, now());
      counted("feed", answers.map(headersOf));
    }
    let worked = false;
    let failure = "";
    let seasonRows = cached?.rows;
    const [epAnswer, seasonAnswer] = answers;
    if (epAnswer) {
      const got = await read(l, epAnswer);
      if ("feed" in got) {
        worked = true;
        set.add(got.feed.items);
      } else {
        failure = got.fail.message;
      }
    }
    if (seasonAnswer) {
      const got = await read(l, seasonAnswer);
      if ("feed" in got) {
        worked = true;
        seasonRows = got.feed.items;
        if (cacheable(got.feed)) {
          const entry = seasons.put(ck, { rows: seasonRows, total: got.feed.total, limit: PAGE_SIZE, raw: got.feed.rawItems }, now());
          if (l.trail) entry.first = seasonAnswer;
        }
      } else {
        failure ||= got.fail.message;
      }
    }
    if (worked) problem = null;
    else if (failure) note(failure);
    if (seasonRows) fromSeason(seasonRows);
  }

  /** 1.3.1: a failure 1.3.0 had for a page the wave read (the cut-off page as 1.3.0 reads it), or none. */
  const failureOf = (p: Trail["pages"][number]): Failure | undefined =>
    "fail" in p.got ? p.got.fail : p.got.feed.wellFormed !== true ? { why: "unavailable", message: "DMM's answer was cut off before the end of the feed." } : undefined;

  /**
   * 1.3.1, a marked season lookup that 1.3.0 answers with an error, after
   * that answer is settled: only where its lookup ended after its first page
   * in a failure that may pass (`fail`), gives the answer that replaces its
   * 503: a refused key or Ether's block in the same wave, then any other
   * failure of it that will not pass (never flagged), else the flagged pick
   * over `prefix` when it has a stream. Every page verdict (the kept first
   * page's too, from the answer kept with it) is computed here and nowhere
   * else; pages naming another IMDb id than `imdb` are gaps. Never throws:
   * on any fault, undefined, which is 1.3.0's own answer.
   */
  function seasonAfter(l: Lookup, t: Trail, season: number, fail: Failure, imdb: string): StreamResponse | { fail: Failure } | undefined {
    try {
      const judge = (p: PrefixPage): PageVerdict => pageVerdict(p.body, p.offset, p.limit, imdb);
      if (t.late !== true || !transient(fail)) return undefined;
      const fails = t.wave === undefined ? [] : t.pages.slice(t.wave).map(failureOf);
      const lasting = fails.find((f) => f?.why === "key" || f?.why === "block") ?? fails.find((f) => f !== undefined && !transient(f));
      if (lasting) return { fail: lasting.why === "miss" ? { why: "unavailable", message: lasting.message } : lasting };
      // A kept first page counts only when a marked call stored it (its answer is kept with it) and it is "full" now.
      const k = t.kept;
      const kept = k?.first !== undefined && judge({ offset: 0, limit: k.limit, body: bodyOf(k.first as Answer) }).kind === "full" ? { rows: k.rows, total: k.total, limit: k.limit } : undefined;
      const pages: PrefixPage[] = t.pages.map((p) => ({ offset: p.offset, limit: p.limit, ...("fail" in p.got ? {} : { body: bodyOf(p.answer) }) }));
      const rows = prefix(pages, l.key, kept, judge);
      if (rows.length === 0) return undefined;
      const set = new StreamSet(SEASON_MAX_ROWS, l.s.services);
      new SeasonPick(set, season, l.s.resultCap).add(rows);
      const streams = set.streams();
      return streams.length > 0 ? { streams, incomplete: true } : undefined;
    } catch {
      return undefined;
    }
  }

  async function stream(type: string, idRaw: string, extra: Record<string, string>, ctx: PluginContext<DmmSettings>): Promise<StreamResponse> {
    const entry = now();
    const target = parseTarget(type, idRaw, extra);
    if (!target) return { streams: [] };
    if (settingsUnread(ctx)) {
      note(SETTINGS_UNREAD);
      return { streams: [] };
    }
    const s = normalizeSettings(ctx.settings as unknown as Record<string, unknown>);
    if (!settingsReady(s)) return { streams: [] };
    const key = await sponsorKey(ctx);
    if (!key) return { streams: [] };
    const l: Lookup = { ctx, s, key, id: keyId(key), torbox: s.services.includes("tb"), end: searchEnd(timing, entry, deadlineAt(ctx)) };
    if (opts.incompleteAnswers === true && hostReadsIncomplete(ctx)) l.trail = { pages: [] };
    const set = new StreamSet(s.resultCap, s.services);
    if (target.type === "series" && target.episode !== undefined && (target.season ?? 0) > 0) {
      await episodeLookup(l, target, set);
    } else if (opts.seasonAnswers && target.type === "series" && target.episode === undefined) {
      // A season lookup is the whole season's answer in Ether's episode pin
      // drawer (1.3.0): the season read whole, or one error for all of it.
      const got = await seasonLookup(l, target);
      if ("fail" in got) {
        // 1.3.1 (marked): decided only now, from the trail; undefined is 1.3.0's own answer.
        const alt = l.trail ? seasonAfter(l, l.trail, target.season as number, got.fail, target.imdb) : undefined;
        const err = alt && "streams" in alt ? undefined : seasonError(alt?.fail ?? got.fail);
        if (alt && "streams" in alt) return alt;
        if (err) throw err;
        return { streams: [] };
      }
      const seasonSet = new StreamSet(SEASON_MAX_ROWS, s.services);
      new SeasonPick(seasonSet, target.season as number, s.resultCap).add(got.rows);
      return { streams: seasonSet.streams() };
    } else {
      await pagedLookup(l, target, set);
    }
    return { streams: set.streams() };
  }

  async function hints(req: DebridCacheHintsRequest, ctx: PluginContext<DmmSettings>): Promise<DebridCacheHintsResponse> {
    const entry = now();
    const end = hintsEnd(hintsTiming, entry, deadlineAt(ctx));
    const cached: Record<string, string[]> = {};
    if (settingsUnread(ctx)) return { cached }; // the switch's value is unknown: off
    const s = normalizeSettings(ctx.settings as unknown as Record<string, unknown>);
    // The owner's switch gates everything: off means no key read, no KV, no request.
    if (!s.shareHashes || !settingsReady(s)) return { cached };
    const wanted = plan(req.candidates, s.includePrivate);
    if (wanted.size === 0) return { cached };
    const key = await sponsorKey(ctx);
    if (!key) return { cached };
    const timeLeft = () => end - now();
    if (timeLeft() < hintsTiming.minFetchMs) return { cached };
    const id = keyId(key);
    const order = [...wanted.keys()];
    const adm = await limiter.reserveAvail(
      ctx.ether,
      id,
      now(),
      s.availabilityPerMinute,
      order.map((svc) => wanted.get(svc)?.length ?? 0),
    );
    if (!adm.ok) return { cached }; // never wait for the limiter on this route
    // Returning nothing beats overrunning Ether's deadline for every hint plugin.
    if (timeLeft() < hintsTiming.minFetchMs) {
      // Reserved, not sent: 1.2.0 gives the calls back; 1.1.0 lets them count a window.
      if (hintsTiming.cancelUnsent) limiter.cancelAvail(adm.at, order.slice(0, adm.granted).map((svc) => wanted.get(svc)?.length ?? 0));
      else limiter.complete("avail", adm.at, adm.granted, now());
      return { cached };
    }
    const services = order.slice(0, adm.granted);
    const timeoutMs = hintsFetchMs(hintsTiming, timeLeft());
    const requests = services.map((svc) => ({
      method: "POST",
      url: `${s.feedUrl}/api/sponsor/availability`,
      headers: { "Content-Type": "application/json", Accept: "application/json", "x-api-key": key },
      body: JSON.stringify({ service: svc, hashes: wanted.get(svc) }),
      timeoutMs,
    }));
    let answers: HostFetchManyResult[];
    try {
      answers = await ctx.ether.http.fetchMany(requests, { concurrency: requests.length });
    } catch {
      limiter.complete("avail", adm.at, adm.granted, now());
      return { cached };
    }
    limiter.complete("avail", adm.at, adm.granted, now());
    // Both services' answers are one update.
    counted("avail", services.map((_, i) => (answers?.[i] && !answers[i].error ? answers[i].headers : undefined)));
    for (let i = 0; i < services.length; i++) {
      const svc = services[i];
      const ans = answers?.[i];
      if (!ans || ans.error || typeof ans.status !== "number") continue;
      // 1.2.0 keeps these pauses in memory (in force at once) for the next reservation to write.
      if (ans.status === 429) {
        if (!counts(ans.headers)) {
          const until = now() + retryAfterMs(ans.headers, now());
          if (hintsTiming.holdPauses) limiter.holdRate(["avail"], until);
          else await limiter.pauseRate(ctx.ether, ["avail"], until, now());
        }
        continue;
      }
      // The docs do not give this endpoint's error statuses; a 401/403 is read as a refused key.
      if (ans.status === 401 || ans.status === 403) {
        const until = now() + KEY_ERROR_BACKOFF_MS;
        if (hintsTiming.holdPauses) limiter.holdKey(id, until, String(ans.status), "all");
        else await limiter.pauseKey(ctx.ether, id, until, String(ans.status), "all");
        continue;
      }
      if (ans.status !== 200) continue;
      for (const hash of readAvailability(svc, wanted.get(svc) ?? [], ans.body ?? "")) {
        (cached[hash] ??= []).push(SERVICE_TO_KIND[svc]);
      }
    }
    return { cached };
  }

  async function health(ctx: PluginContext<DmmSettings>): Promise<HealthResponse> {
    if (settingsUnread(ctx)) return { status: "attention", reason: SETTINGS_UNREAD };
    const s = normalizeSettings(ctx.settings as unknown as Record<string, unknown>);
    if (!settingsReady(s)) return { status: "attention", reason: `Set the feed address to https://${DMM_HOST}.` };
    const key = await sponsorKey(ctx);
    if (!key) return { status: "attention", reason: "Add your DMM sponsor key in the plugin settings." };
    if (!(await poolIsOne(ctx.ether))) return { status: "attention", reason: refusalText({ ok: false, reason: "pool" }) };
    const t = now();
    const st = await limiter.status(ctx.ether, keyId(key), t, s.feedPerMinute);
    const attention = (reason: string): HealthResponse => ({ status: "attention", reason });
    if (st.broken) return attention(refusalText({ ok: false, reason: st.broken }));
    const kp = st.keyPause;
    if (kp && (kp.scope === "all" || s.services.includes("tb"))) {
      return attention(refusalText({ ok: false, reason: "key", code: kp.code, scope: kp.scope, until: kp.until, retryAfterSec: 0 }));
    }
    if (st.feedPause) {
      return attention(
        st.feedPause.why === "state"
          ? refusalText({ ok: false, reason: "state" })
          : refusalText({ ok: false, reason: "rate", until: st.feedPause.until, retryAfterSec: 0 }),
      );
    }
    if (st.feedFullUntil) return attention(refusalText({ ok: false, reason: "full", until: st.feedFullUntil, retryAfterSec: 0 }));
    if (problem) return attention(`At ${clock(problem.at)} a search got nothing from DMM: ${problem.message} This clears with the next search that works.`);
    return { status: "ok" };
  }

  async function test(ctx: PluginContext<DmmSettings>): Promise<TestResponse> {
    const entry = now();
    const end = callEnd(ctx, entry, TEST_ROUTE_MS);
    if (settingsUnread(ctx)) return { ok: false, message: SETTINGS_UNREAD.replace("is sent", "was sent") + " Test again." };
    const s = normalizeSettings(ctx.settings as unknown as Record<string, unknown>);
    if (!settingsReady(s)) return { ok: false, message: `Set the feed address to https://${DMM_HOST}.` };
    const key = await sponsorKey(ctx);
    if (!key) return { ok: false, message: "Add your DMM sponsor key, then test again." };
    const id = keyId(key);
    const torbox = s.services.includes("tb");
    const tooLate: TestResponse = { ok: false, message: "Too little of Ether's time was left to ask DMM, so nothing was sent; test again." };
    if (end - now() < MIN_FETCH_MS) return tooLate;
    const adm = await limiter.reserveFeed(ctx.ether, id, now(), { perMinute: s.feedPerMinute, torbox, ignoreKeyPause: true });
    if (!adm.ok) {
      switch (adm.reason) {
        case "pool":
          return { ok: false, message: "Set this plugin's instance pool to 1 under More options; nothing is sent to DMM until then." };
        case "kv":
          return { ok: false, message: "Plugin storage is unavailable, so nothing was sent to DMM." };
        case "state":
          return { ok: false, message: "The plugin's rate record was damaged and has been reset; test again in a minute." };
        case "rate":
          return { ok: false, message: `DMM asked to slow down; try again in ${adm.retryAfterSec} s.` };
        default:
          return { ok: false, message: `The feed limit is used up for this minute; try again in ${adm.retryAfterSec} s.` };
      }
    }
    const timeoutMs = Math.min(timing.fetchMaxMs, end - now());
    if (timeoutMs < MIN_FETCH_MS) {
      limiter.complete("feed", adm.at, 1, now()); // reserved, not sent
      return tooLate;
    }
    let res: { status: number; headers?: Record<string, string>; body?: string };
    try {
      res = await ctx.ether.http.fetch({
        url: pageUrl(s.feedUrl, s.services, TEST_TARGET, 1, 0),
        headers: { Accept: ACCEPT_XML, "x-api-key": key },
        timeoutMs,
      });
    } catch (e) {
      limiter.complete("feed", adm.at, 1, now());
      if (isIndexerBlock(e)) {
        note(INDEXER_BLOCK); // health reports it, as after a search
        return { ok: false, message: INDEXER_BLOCK };
      }
      return { ok: false, message: "Could not reach DMM." };
    }
    limiter.complete("feed", adm.at, 1, now());
    counted("feed", [res.headers]);
    const out = readPage(res);
    switch (out.kind) {
      case "ok":
        await limiter.clearKeyPause(ctx.ether, id);
        problem = null;
        return { ok: true, message: `Connected to DMM; the cached feed for ${s.services.join(", ").toUpperCase()} answered.` };
      case "key": {
        await limiter.pauseKey(ctx.ether, id, now() + KEY_ERROR_BACKOFF_MS, out.code, out.scope);
        if (out.scope === "tb") {
          return {
            ok: false,
            message: `DMM has no TorBox key linked to your account (error ${out.code}), so searches that include TorBox fail; link TorBox at DMM or turn TorBox off here. Real-Debrid, AllDebrid and the availability check are not affected.`,
          };
        }
        // 1.3.0 shows no text DMM wrote, not even with the key taken out.
        const desc = opts.seasonAnswers ? "" : safeDescription(out.description, key);
        return { ok: false, message: `DMM refused the sponsor key (error ${out.code}${desc ? `: ${desc}` : ""}).` };
      }
      case "rate": {
        if (counts(out.retryHeaders)) {
          const room = (await limiter.status(ctx.ether, id, now(), s.feedPerMinute)).feedFullUntil;
          const left = room ? ` try again in ${Math.max(1, Math.ceil((room - now()) / 1000))} s` : " try again";
          return { ok: false, message: `The feed limit is used up for this minute;${left}.` };
        }
        const wait = retryAfterMs(out.retryHeaders, now());
        await limiter.pauseRate(ctx.ether, ["feed"], now() + wait, now());
        return { ok: false, message: `DMM asked to slow down; try again in ${Math.ceil(wait / 1000)} s.` };
      }
      default:
        return { ok: false, message: errorText(out) };
    }
  }

  const instance = plugin<DmmSettings>({
    manifest: opts.manifest,
    defaultSettings: DEFAULT_SETTINGS,
    host: opts.host,
    routes: {
      health: (ctx) => health(ctx),
      configure: (settings) => ({ errors: validateSettings(settings as unknown as Record<string, unknown>) }),
      test: (ctx) => test(ctx),
      stream: (req, ctx) => stream(req.type, req.id, req.extra ?? {}, ctx),
      ...(opts.cacheHints ? { debridCacheHints: (req: DebridCacheHintsRequest, ctx: PluginContext<DmmSettings>) => hints(req, ctx) } : {}),
    },
  });

  if (!opts.incompleteAnswers) return { instance, handle: (req) => instance.handle(req) };
  // 1.3.1: Ether's hostApiVersion reaches the routes as a header (HOST_API_HEADER); one sent by the caller is dropped.
  const handle = (req: RawRequest): MaybePromise<RawResponse> => {
    const v = (req as RawRequest & { hostApiVersion?: unknown }).hostApiVersion;
    const headers: Record<string, string | string[]> = {};
    for (const [k, val] of Object.entries(req.headers ?? {})) if (k.toLowerCase() !== HOST_API_HEADER) headers[k] = val;
    if (typeof v === "number" && Number.isFinite(v)) headers[HOST_API_HEADER] = String(v);
    return instance.handle({ ...req, headers });
  };
  return { instance, handle };
}
