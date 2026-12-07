// Season packs for episode lookups. DMM's episode search (`season` with `ep`)
// leaves season packs out, so an episode lookup also reads the season's first
// page (`season` alone) and keeps from it the packs that cover the season and
// the rows that name exactly the episode. Ether picks the episode's file
// inside a pack itself; the plugin only passes the pack's title and hash on.
// The page is kept in instance memory for a few minutes, so the season's
// other episodes (and Ether's season search) are answered from it.

import type { Service } from "./config.ts";
import { feedPath, stripTitle, type StreamSet } from "./feed.ts";
import { sha256Hex } from "./sha256.ts";
import type { FeedItem, ParsedFeed } from "./torznab.ts";

/** How long a season page is kept. */
export const SEASON_CACHE_MS = 5 * 60_000;
/** How many season pages are kept; the oldest goes first. */
export const SEASON_CACHE_MAX = 32;
/** The widest episode or season range read as a range; wider is not a range. */
const MAX_SPAN = 200;

export type RowKind = "episode" | "pack";

interface TitleRead {
  /** Episode spans the title names: [season, first, last]; season -1 when the title gives none next to it. */
  spans: Array<[number, number, number]>;
  /** Seasons a pack token names (`S01`, `S01S02`, `S01-S05`, `Season 1`, `Seasons 1-3`). */
  seasons: Set<number>;
  /** Explicit series-wide wording (`complete series`, `all seasons`, a series or seasons collection). */
  seriesWide: boolean;
  /** Something that says the title is not a whole-season pack: a date, or a part, volume, disc, cour, specials, OVAs or extras (not when only added: `+ Specials`). */
  notPack: boolean;
  /** Something that cannot be read safely (a range across seasons, a backwards range, an episode with no season, a bare number after a season). */
  bad: boolean;
}

// The left edge of a token: the start, or a character that is not a letter or digit.
const EDGE = "(?:^|[^0-9A-Za-z])";
// `S01E07`, `S01.EP05`, `S01E07v2`; `T01E07` (temporada).
const SXE = new RegExp(`${EDGE}[ST](\\d{1,4})[ ._-]?EP?(\\d{1,3})(?:v\\d)?(?!\\d)`, "gi");
// `1x07`, `1x7`, `1x07v2`; the edge is captured to guard `5.1x264`. Letters after the x (`2xRus`) never match.
const NXM = /(^|[^0-9A-Za-z])(\d{1,2})x(\d{1,3})(?:v\d)?(?![0-9A-Za-z])/gi;
const BARE_EP = new RegExp(`${EDGE}(?:episodes?|episodios?|ep|e)[ ._-]?(\\d{1,3})(?:v\\d)?(?![0-9A-Za-z])`, "gi");
// `Cap.105`: season and episode in one number (Spanish releases).
const CAP = new RegExp(`${EDGE}cap(?:itulo|ítulo)?[ ._-]?(\\d{1,4})(?![0-9A-Za-z])([-_~]\\d)?`, "gi");
// A season token: `S01`, also when the next one follows at once (`S01S02`).
const S_TOKEN = new RegExp(`${EDGE}S(\\d{1,2})(?=S\\d|[^0-9A-Za-z]|$)`, "gi");
const S_ADJACENT = /S(\d{1,2})(?=S\d|[^0-9A-Za-z]|$)/iy;
const S_WORD = /(?:^|[^A-Za-z])(?:seasons?|saisons?|temporadas?|staffel|stagione)[ ._-]?(\d{1,2})(?!\d)/gi;
const SERIES_WIDE = /(?:^|[^A-Za-z])(?:complete[ ._-]+series|all[ ._-]+seasons)(?![A-Za-z])/i;
const COLLECTION = /(?:^|[^A-Za-z])collection(?![A-Za-z])/i;
const SERIES_WORD = /(?:^|[^A-Za-z])(?:series|seasons?)(?![A-Za-z])/i;
// After the season token: a set smaller than the season.
const SUB_SEASON = /(?:^|[^A-Za-z])(part|vol|volume|disc|disk|cour|specials?|ovas?|extras?)(?![A-Za-z])/gi;
// Before such a word: it is added to the pack (`+ Specials`, `& Extras`, `with Extras`, `incl. Specials`), not the pack itself.
const ADDED = /(?:[+&]|(?:^|[^A-Za-z])(?:and|with|incl|including))[ ._-]*$/i;
const DATE = /(?:^|[^0-9])(?:19|20)\d{2}[ ._-](?:0[1-9]|1[0-2])[ ._-](?:0[1-9]|[12]\d|3[01])(?!\d)/;
// A bare number after a spaced hyphen (`S02 - 46`, `S2 - 07`, `S2 - 05v2`): an absolute episode, not a range.
const SPACED_NUM = /[ ._]*[-~][ ._]*\d{1,3}(?:v\d{1,2})?(?![0-9A-Za-z])/y;
// Hyphen-like characters read as `-`.
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

// What may follow an episode token: a range (`-E09`, `-S01E09`, `-09`) or a list (`E08`, `.E08`, `&E08`).
// With the `E` repeated a range may be spaced; a bare number needs a tight `-` or `~`.
const E_RANGE = /[ ._]?(?:-|~|to)[ ._]?(?:S(\d{1,4})[ ._-]?)?EP?(\d{1,3})(?:v\d)?(?!\d)/iy;
const E_RANGE_NUM = /[-~](\d{1,3})(?:v\d)?(?![0-9A-Za-z])/y;
const E_LIST = /(?:[ ._]?[,&+][ ._]?|[ ._-]?)EP?(\d{1,3})(?:v\d)?(?!\d)/iy;
// After `1x07`: `-08`, `-1x08`, `&1x08`.
const X_RANGE = /(?:[ ._]?[-~][ ._]?(\d{1,2})x|[-~])(\d{2,3})(?![0-9A-Za-z])/iy;
const X_LIST = /[ ._]?[,&+][ ._]?(?:(\d{1,2})x)?(\d{2,3})(?![0-9A-Za-z])/iy;
// After a season token: `-S05`, ` to S05` (the `S` repeated), `-05` (tight).
const S_RANGE = /(?:[ ._]?(?:[-~]|to)[ ._]?S|[-~])(\d{1,2})(?![0-9A-Za-z])/iy;
// After a season word: `1-3` (tight), `1 to 3`.
const W_RANGE = /(?:[-~]|[ ._]?to[ ._]?)(\d{1,2})(?!\d)/iy;
const W_LIST = /[ ._]?(?:,|&|\+|and)[ ._]?(\d{1,2})(?!\d)/iy;

function sticky(re: RegExp, s: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(s);
}

/** Reads the episodes after a first one at `pos`; returns where reading stopped. */
function followEpisodes(t: string, pos: number, season: number, first: number, out: TitleRead, x: boolean): number {
  let last = first;
  out.spans.push([season, first, first]);
  for (;;) {
    let m = sticky(x ? X_RANGE : E_RANGE, t, pos);
    if (m) {
      const s2 = m[1] !== undefined ? Number(m[1]) : season;
      const to = Number(m[2]);
      if (s2 !== season || to < last || to - last > MAX_SPAN) out.bad = true;
      else out.spans.push([season, last, to]);
      last = to;
    } else if (!x && (m = sticky(E_RANGE_NUM, t, pos))) {
      const to = Number(m[1]);
      if (to < last || to - last > MAX_SPAN) out.bad = true;
      else out.spans.push([season, last, to]);
      last = to;
    } else if ((m = sticky(x ? X_LIST : E_LIST, t, pos))) {
      const s2 = x && m[1] !== undefined ? Number(m[1]) : season;
      last = Number(x ? m[2] : m[1]);
      if (s2 !== season) out.bad = true;
      else out.spans.push([season, last, last]);
    } else {
      return pos;
    }
    pos += m[0].length;
  }
}

function addSeasons(out: TitleRead, from: number, to: number): void {
  if (to < from || to - from > MAX_SPAN) {
    out.bad = true;
    return;
  }
  for (let s = from; s <= to; s++) out.seasons.add(s);
}

/** Whether `s` names a set smaller than a season that is not merely added to the pack. */
function hasSubSeason(s: string): boolean {
  SUB_SEASON.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SUB_SEASON.exec(s)) !== null) {
    if (!ADDED.test(s.slice(0, m.index + m[0].length - m[1].length))) return true;
  }
  return false;
}

/** After a season token or word: a bare number behind a spaced hyphen makes the title unreadable. */
function checkTail(t: string, pos: number, out: TitleRead): void {
  if (sticky(SPACED_NUM, t, pos)) out.bad = true;
}

export function readTitle(title: string): TitleRead {
  const t = (title || "").replace(DASHES, "-");
  const out: TitleRead = { spans: [], seasons: new Set(), seriesWide: false, notPack: DATE.test(t), bad: false };
  let m: RegExpExecArray | null;
  /** Where the first season token or word starts. */
  let seasonAt = -1;
  const sawSeason = (at: number) => {
    if (seasonAt < 0 || at < seasonAt) seasonAt = at;
  };

  SXE.lastIndex = 0;
  while ((m = SXE.exec(t)) !== null) {
    SXE.lastIndex = followEpisodes(t, SXE.lastIndex, Number(m[1]), Number(m[2]), out, false);
  }
  NXM.lastIndex = 0;
  while ((m = NXM.exec(t)) !== null) {
    const ep = Number(m[3]);
    // `5.1x264` (audio channels before a codec) and `x264`/`x265` numbers are not episodes.
    if ((m[1] === "." && /\d/.test(t[m.index - 1] ?? "")) || ep === 264 || ep === 265) continue;
    NXM.lastIndex = followEpisodes(t, NXM.lastIndex, Number(m[2]), ep, out, true);
  }

  S_TOKEN.lastIndex = 0;
  while ((m = S_TOKEN.exec(t)) !== null) {
    sawSeason(m.index);
    let pos = S_TOKEN.lastIndex;
    let last = Number(m[1]);
    out.seasons.add(last);
    let a: RegExpExecArray | null;
    while ((a = sticky(S_ADJACENT, t, pos))) {
      last = Number(a[1]);
      out.seasons.add(last);
      pos += a[0].length;
    }
    const r = sticky(S_RANGE, t, pos);
    if (r) {
      addSeasons(out, last, Number(r[1]));
      pos += r[0].length;
    }
    checkTail(t, pos, out);
    S_TOKEN.lastIndex = pos;
  }
  S_WORD.lastIndex = 0;
  while ((m = S_WORD.exec(t)) !== null) {
    sawSeason(m.index);
    let pos = S_WORD.lastIndex;
    let last = Number(m[1]);
    out.seasons.add(last);
    for (;;) {
      let c: RegExpExecArray | null;
      if ((c = sticky(W_RANGE, t, pos))) {
        addSeasons(out, last, Number(c[1]));
      } else if ((c = sticky(W_LIST, t, pos))) {
        out.seasons.add(Number(c[1]));
      } else {
        break;
      }
      last = Number(c[1]);
      pos += c[0].length;
    }
    checkTail(t, pos, out);
    S_WORD.lastIndex = pos;
  }
  if (hasSubSeason(seasonAt >= 0 ? t.slice(seasonAt) : t)) out.notPack = true;
  out.seriesWide = SERIES_WIDE.test(t) || (COLLECTION.test(t) && SERIES_WORD.test(t));

  // `Season 1 Episode 7`, `S01 Ep 7`, `Temporada 1 Cap 105`: episodes with the season named apart. With no single season, unreadable.
  if (out.spans.length === 0) {
    const bare: TitleRead = { spans: [], seasons: new Set(), seriesWide: false, notPack: false, bad: false };
    BARE_EP.lastIndex = 0;
    while ((m = BARE_EP.exec(t)) !== null) {
      BARE_EP.lastIndex = followEpisodes(t, BARE_EP.lastIndex, -1, Number(m[1]), bare, false);
    }
    const only = out.seasons.size === 1 ? [...out.seasons][0] : -1;
    CAP.lastIndex = 0;
    while ((m = CAP.exec(t)) !== null) {
      // Three digits: season and two-digit episode (`105`); four: two and two (`1012`). Read only when the season agrees.
      const d = m[1];
      const s = d.length === 3 ? Number(d.slice(0, 1)) : d.length === 4 ? Number(d.slice(0, 2)) : -2;
      const e = Number(d.slice(-2));
      if (m[2] !== undefined || s !== only || e === 0) bare.bad = true;
      else bare.spans.push([s, e, e]);
    }
    if (bare.spans.length > 0 || bare.bad) {
      if (bare.bad || only < 0) {
        out.bad = true;
      } else {
        out.spans = bare.spans.map(([, a, b]) => [only, a, b]);
      }
    }
  }
  return out;
}

/**
 * What a season-page row is to episode `episode` of season `season`: the
 * episode itself (alone, in a list or in an inclusive range), a pack covering
 * the season (a season pack naming no episode, or a pack with explicit
 * series-wide wording), or null: another episode, another season, a part of
 * a season, or a title that cannot be read safely. When in doubt, null: a
 * wrong pack costs the viewer a failed attempt, a missed one only a candidate.
 */
export function seasonRowKind(title: string, season: number, episode: number): RowKind | null {
  const r = readTitle(stripTitle(title));
  if (r.bad) return null;
  if (r.spans.length > 0) return r.spans.some(([s, a, b]) => s === season && a <= episode && episode <= b) ? "episode" : null;
  if (r.notPack) return null;
  if (r.seasons.size > 0) return r.seasons.has(season) ? "pack" : null;
  return r.seriesWide ? "pack" : null;
}

/** The season page's rows for one episode, in page order: exact hits, then packs. */
export function seasonRowsFor(rows: FeedItem[], season: number, episode: number): { hits: FeedItem[]; packs: FeedItem[] } {
  const hits: FeedItem[] = [];
  const packs: FeedItem[] = [];
  for (const row of rows) {
    const k = seasonRowKind(row.title, season, episode);
    if (k === "episode") hits.push(row);
    else if (k === "pack") packs.push(row);
  }
  return { hits, packs };
}

/**
 * The most rows a season answer (1.3.0) reads and answers: five pages of
 * 100. A season with more is answered from its first 500 rows.
 */
export const SEASON_MAX_ROWS = 500;

/**
 * What a season-page row counts against in a season answer (1.3.0): one
 * slot per episode of `season` it names (`e7`), "pack" for a pack covering
 * the season (as seasonRowKind reads one), or "other" for anything else
 * (another season, a part of a season, a title that cannot be read safely).
 */
export function seasonRowSlots(title: string, season: number): string[] {
  const r = readTitle(stripTitle(title));
  if (r.bad) return ["other"];
  if (r.spans.length > 0) {
    const eps = new Set<number>();
    for (const [s, a, b] of r.spans) if (s === season) for (let e = a; e <= b; e++) eps.add(e);
    return eps.size > 0 ? [...eps].map((e) => `e${e}`) : ["other"];
  }
  if (!r.notPack && (r.seasons.size > 0 ? r.seasons.has(season) : r.seriesWide)) return ["pack"];
  return ["other"];
}

/**
 * Fills a season answer (1.3.0) with the result cap applied per episode, not
 * across the season: each episode keeps up to `cap` releases, packs up to
 * `cap` of their own and everything else up to `cap` too, and the whole
 * answer at most SEASON_MAX_ROWS. A release naming several episodes is kept
 * only while every one of them has room (Ether adds it to each episode's
 * row), and counts for each. Rows already kept (same
 * info hash) only add their cached services.
 */
export class SeasonPick {
  private used = new Map<string, number>();

  constructor(
    private readonly set: StreamSet,
    private readonly season: number,
    private readonly cap: number,
  ) {}

  add(rows: FeedItem[]): void {
    for (const row of rows) {
      if (!row.infoHash) continue;
      if (this.set.has(row.infoHash)) {
        this.set.add([row]);
        continue;
      }
      if (this.set.size >= SEASON_MAX_ROWS) continue;
      const slots = seasonRowSlots(row.title, this.season);
      if (!slots.every((k) => (this.used.get(k) ?? 0) < this.cap)) continue;
      const before = this.set.size;
      this.set.add([row]);
      if (this.set.size === before) continue;
      for (const k of slots) this.used.set(k, (this.used.get(k) ?? 0) + 1);
    }
  }
}

/** A season's first page as fetched: its rows before any cap, DMM's total, and the limit asked. */
export interface SeasonPage {
  rows: FeedItem[];
  total?: number;
  limit: number;
  /** The page's raw item count (ParsedFeed.rawItems), which may exceed its rows. */
  raw?: number;
  /**
   * 1.3.1, set only on a page a call from an Ether that reads the flag
   * stored (right after the put, so the entry's time and place are 1.3.0's):
   * the host's answer the page was read from, as it was (a reference; nothing
   * is read from it then). A later marked lookup that ends in a failure that
   * may pass judges it then; only a "full" verdict lets a flagged season
   * answer start from this page. Never read by anything 1.3.0 does.
   */
  first?: unknown;
}

/**
 * Whether a fetched page may be kept: a whole, well-formed document with a
 * total that is at least the rows it holds. Any other page still answers the
 * lookup that fetched it, but is never kept, so it never answers alone.
 */
export function cacheable(feed: ParsedFeed): boolean {
  return feed.wellFormed === true && feed.total !== undefined && feed.total >= feed.items.length;
}

/** The page holds the whole season: DMM's total fits in it. With no total, never. */
export function pageComplete(p: SeasonPage): boolean {
  return p.total !== undefined && p.total <= p.rows.length;
}

/** The cache key: a fingerprint of the sponsor key, the feed path, the IMDb id and the season. Never the key itself. */
export function seasonCacheKey(sponsorKey: string, origin: string, services: Service[], imdb: string, season: number): string {
  return sha256Hex(`dmm-season/v1\n${sponsorKey}\n${origin}${feedPath(services)}\n${imdb}\n${season}`).slice(0, 32);
}

/** Season pages in instance memory, for SEASON_CACHE_MS, at most SEASON_CACHE_MAX, oldest out. */
export class SeasonCache {
  private pages = new Map<string, SeasonPage & { at: number }>();

  get size(): number {
    return this.pages.size;
  }

  get(key: string, now: number): SeasonPage | undefined {
    const p = this.pages.get(key);
    if (!p) return undefined;
    if (now < p.at || now - p.at >= SEASON_CACHE_MS) {
      this.pages.delete(key);
      return undefined;
    }
    return p;
  }

  /** Keeps the page as 1.3.0 does; returns the entry kept (1.3.1 may then set its `first`, nothing else). */
  put(key: string, page: SeasonPage, now: number): SeasonPage {
    this.pages.delete(key);
    const entry = { rows: page.rows, total: page.total, limit: page.limit, raw: page.raw, at: now };
    this.pages.set(key, entry);
    while (this.pages.size > SEASON_CACHE_MAX) {
      const oldest = this.pages.keys().next().value;
      if (oldest === undefined) break;
      this.pages.delete(oldest);
    }
    return entry;
  }
}
