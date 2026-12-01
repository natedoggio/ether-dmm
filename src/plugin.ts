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
  type SearchTarget,
  type Timing,
} from "./feed.ts";
import { SeasonCache, cacheable, pageComplete, seasonCacheKey, seasonRowsFor } from "./season.ts";
import type { FeedItem, ParsedFeed } from "./torznab.ts";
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
  /** Clock in ms (tests replace it). */
  now?: () => number;
  /** Host client (tests pass the SDK mock host). */
  host?: EtherHost;
}

export interface DmmPlugin {
  instance: PluginInstance<DmmSettings>;
  handle(req: RawRequest): MaybePromise<RawResponse>;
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
  }

  /** A sent request: DMM's answer, or the host's error for it. */
  type Answer = { res: { status: number; headers?: Record<string, string>; body?: string } } | { error: unknown };

  /** Season pages in this instance's memory (season.ts). */
  const seasons = new SeasonCache();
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

  /** Both requests at once; each answer in order. */
  async function fetchTwo(l: Lookup, urls: [string, string], timeoutMs: number): Promise<Answer[]> {
    let got: HostFetchManyResult[];
    try {
      got = await l.ctx.ether.http.fetchMany(urls.map((u) => feedRequest(l, u, timeoutMs)), { concurrency: 2 });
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
  async function read(l: Lookup, a: Answer): Promise<{ feed: ParsedFeed } | { fail: string }> {
    if ("error" in a) {
      const code = (a.error as { code?: unknown } | null)?.code;
      return { fail: isIndexerBlock(a.error) ? INDEXER_BLOCK : code === "timeout" ? "DMM did not answer a search in time." : "Could not reach DMM." };
    }
    const out = readPage(a.res);
    switch (out.kind) {
      case "ok":
        return { feed: out.feed };
      case "rate": {
        if (counts(out.retryHeaders)) return { fail: "DMM answered that this minute's feed limit is used up." };
        const until = now() + retryAfterMs(out.retryHeaders, now());
        await limiter.pauseRate(l.ctx.ether, ["feed"], until, now());
        return { fail: `DMM asked to slow down; searches resume at ${clock(until)}.` };
      }
      case "key": {
        const until = now() + KEY_ERROR_BACKOFF_MS;
        await limiter.pauseKey(l.ctx.ether, l.id, until, out.code, out.scope);
        return { fail: `${keyMessage(out.code, out.scope)}; searches pause until ${clock(until)}.` };
      }
      default:
        return { fail: out.message };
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
        note(got.fail);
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
          answers = await fetchTwo(l, [epUrl, seasonUrl], timeoutMs);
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
        failure = got.fail;
      }
    }
    if (seasonAnswer) {
      const got = await read(l, seasonAnswer);
      if ("feed" in got) {
        worked = true;
        seasonRows = got.feed.items;
        if (cacheable(got.feed)) seasons.put(ck, { rows: seasonRows, total: got.feed.total, limit: PAGE_SIZE }, now());
      } else {
        failure ||= got.fail;
      }
    }
    if (worked) problem = null;
    else if (failure) note(failure);
    if (seasonRows) fromSeason(seasonRows);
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
    const set = new StreamSet(s.resultCap, s.services);
    if (target.type === "series" && target.episode !== undefined && (target.season ?? 0) > 0) await episodeLookup(l, target, set);
    else await pagedLookup(l, target, set);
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
        const desc = safeDescription(out.description, key);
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
        return { ok: false, message: out.message };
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

  return { instance, handle: (req) => instance.handle(req) };
}
